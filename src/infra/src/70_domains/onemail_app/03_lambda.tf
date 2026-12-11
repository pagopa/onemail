# Lambda Sender
data "aws_iam_policy_document" "sender_policy" {
  statement {
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes"
    ]
    resources = [
      data.aws_sqs_queue.high_priority.arn,
      data.aws_sqs_queue.low_priority.arn
    ]
  }

  statement {
    actions = [
      "ses:SendEmail",
      "ses:SendRawEmail",
      "ses:SendTemplatedEmail",
      "ses:SendBulkEmail",
      "ses:SendBulkTemplatedEmail"
    ]
    resources = var.env != "dev" ? distinct(flatten([
      for region in local.ses_authorization_regions : concat(
        ["arn:aws:ses:${region}:${data.aws_caller_identity.current.account_id}:template/*"],
        var.ses_subscription_management.enabled ? ["arn:aws:ses:${region}:${data.aws_caller_identity.current.account_id}:contact-list/${var.ses_subscription_management.contact_list_name}"] : [],
        [for tenant in values(local.tenants) : "arn:aws:ses:${region}:${data.aws_caller_identity.current.account_id}:identity/${tenant.domain}"],
        [for tenant in values(local.tenants) : "arn:aws:ses:${region}:${data.aws_caller_identity.current.account_id}:configuration-set/${tenant.configuration_set_name}"]
      )
    ])) : ["*"]


    dynamic "condition" {
      for_each = length(local.tenants) > 0 ? [1] : []

      content {
        test     = "StringEquals"
        variable = "ses:TenantName"
        values   = [for tenant in values(local.tenants) : tenant.tenant_name]
      }
    }

    dynamic "condition" {
      for_each = length(local.tenants) > 0 ? [1] : []

      content {
        test     = "StringLike"
        variable = "ses:FromAddress"
        values   = [for tenant in values(local.tenants) : "*@${tenant.domain}"]
      }
    }
  }

  statement {
    actions = [
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:GetItem",
      "dynamodb:Query",
      "dynamodb:BatchWriteItem",
      "dynamodb:BatchGetItem"
    ]
    resources = [
      data.aws_dynamodb_table.EmailStatusHistory.arn,
      "${data.aws_dynamodb_table.EmailStatusHistory.arn}/index/${local.gsis["gsi_request_id_idx"].name}"
    ]
  }

  statement {
    sid       = "EmailAttachmentsReadAccess"
    actions   = ["s3:GetObject"]
    resources = ["${data.aws_s3_bucket.email_attachments.arn}/*"]
  }

  dynamic "statement" {
    for_each = local.dynamodb_kms_key_arn != null ? [local.dynamodb_kms_key_arn] : []

    content {
      actions = [
        "kms:Decrypt",
        "kms:Encrypt"
      ]

      resources = [statement.value]
    }
  }
}

# Keep the registry module explicitly pinned for deterministic integrity checks in CI.
module "security_group_lambda_sender" {
  source = "git::https://github.com/terraform-aws-modules/terraform-aws-security-group.git?ref=a0abc9d3a6d94b055fda01b4c935020629585ec6" # v4.17.2

  name        = "${local.project_nodomain}-sg-lambda-sender"
  description = "Security group for sender lambda"
  vpc_id      = data.aws_vpc.core.id

  egress_cidr_blocks      = []
  egress_ipv6_cidr_blocks = []

  egress_with_cidr_blocks = [
    {
      from_port   = 443
      to_port     = 443
      protocol    = "tcp"
      description = "HTTPS to VPC"
      cidr_blocks = data.aws_vpc.core.cidr_block
    },
    {
      from_port   = 443
      to_port     = 443
      protocol    = "tcp"
      description = "HTTPS to public endpoints via NAT"
      cidr_blocks = "0.0.0.0/0"
    }
  ]
}

resource "aws_security_group_rule" "lambda_sender_egress_dynamodb" {
  type              = "egress"
  security_group_id = module.security_group_lambda_sender.security_group_id
  from_port         = 443
  to_port           = 443
  protocol          = "tcp"
  prefix_list_ids   = [data.aws_vpc_endpoint.dynamodb.prefix_list_id]
  description       = "HTTPS to DynamoDB gateway endpoint"

  depends_on = [module.security_group_lambda_sender]
}

module "lambda_sender" {
  source = "./.terraform/modules/aws_modules/IDVH/lambda"

  env                = var.env
  product_name       = "onemail"
  idvh_resource_tier = "standard"

  name        = "${local.project_nodomain}-lambda-sender"
  description = "Lambda function responsible for sending emails, triggered by SQS messages from both high and low priority queues"

  package_path       = "${path.module}/${var.lambda_sender.package_path}"
  lambda_policy_json = data.aws_iam_policy_document.sender_policy.json

  memory_size                    = 256
  reserved_concurrent_executions = var.lambda_sender.reserved_concurrent_executions
  environment_variables = merge(
    {
      AWS_EMAIL_DB_TABLE               = data.aws_dynamodb_table.EmailStatusHistory.name
      AWS_EMAIL_DB_REQUEST_ID_GSI      = local.gsis["gsi_request_id_idx"].name
      HIGH_PRIORITY_QUEUE_ARN          = data.aws_sqs_queue.high_priority.arn
      LOW_PRIORITY_QUEUE_ARN           = data.aws_sqs_queue.low_priority.arn
      SERVICE_PREFIX                   = "${local.project_nodomain}"
      AWS_CLOUDWATCH_METRICS_NAMESPACE = "${local.project_nodomain}-lambda-sender"
      NODE_ENV                         = "production"
      POWERTOOLS_LOG_LEVEL             = "DEBUG"
      AWS_ATTACHMENTS_BUCKET           = data.aws_s3_bucket.email_attachments.bucket
      SES_CONTACT_LIST_ENABLED         = tostring(var.ses_subscription_management.enabled)
      SES_CONTACT_LIST_NAME            = var.ses_subscription_management.enabled ? var.ses_subscription_management.contact_list_name : ""
      SES_CONTACT_LIST_TOPIC_NAME      = var.ses_subscription_management.enabled ? var.ses_subscription_management.topic_name : ""
    },
    var.ses_multi_region_endpoint_enabled ? {
      SES_MULTI_REGION_ENDPOINT_ID = data.aws_ssm_parameter.ses_multi_region_endpoint_id[0].value
    } : {}
  )
  vpc_subnet_ids         = data.aws_subnets.private.ids
  vpc_security_group_ids = [module.security_group_lambda_sender.security_group_id]

  tags = module.tag_config.tags
}

resource "aws_lambda_event_source_mapping" "high_priority_sender" {
  event_source_arn        = data.aws_sqs_queue.high_priority.arn
  function_name           = module.lambda_sender.lambda_function_arn
  function_response_types = ["ReportBatchItemFailures"]
  scaling_config { maximum_concurrency = 8 } # To adjust based on expected load for high priority tasks
}

resource "aws_lambda_event_source_mapping" "low_priority_sender" {
  event_source_arn        = data.aws_sqs_queue.low_priority.arn
  function_name           = module.lambda_sender.lambda_function_arn
  function_response_types = ["ReportBatchItemFailures"]
  scaling_config { maximum_concurrency = 2 } # To adjust based on expected load for low priority tasks
}

# Lambda Config Set Processor
data "aws_iam_policy_document" "set_processor_policy" {
  statement {
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes"
    ]
    resources = [data.aws_sqs_queue.sqs_set_processor.arn] # Broad permissions for SQS queues, to be refined with specific ARNs when queue is created
  }

  statement {
    actions = [
      "sqs:SendMessage"
    ]
    resources = [
      data.aws_sqs_queue.high_priority.arn,
      data.aws_sqs_queue.low_priority.arn
    ]
  }

  statement {
    actions = [
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:GetItem",
      "dynamodb:Query",
      "dynamodb:BatchWriteItem",
      "dynamodb:BatchGetItem"
    ]
    resources = [
      data.aws_dynamodb_table.EmailStatusHistory.arn,
      "${data.aws_dynamodb_table.EmailStatusHistory.arn}/index/${local.gsis["gsi_provider_message_id_idx"].name}"
    ]
  }

  statement {
    sid = "DynamoDBBlacklistWriteAccess"

    actions = [
      "dynamodb:PutItem"
    ]
    resources = [
      data.aws_dynamodb_table.Blacklist.arn
    ]
  }

  dynamic "statement" {
    for_each = toset(compact([
      local.dynamodb_kms_key_arn,
      local.blacklist_kms_key_arn
    ]))

    content {
      actions = [
        "kms:Decrypt",
        "kms:Encrypt"
      ]

      resources = [statement.value]
    }
  }
}


module "security_group_lambda_set_processor" {
  source = "git::https://github.com/terraform-aws-modules/terraform-aws-security-group.git?ref=a0abc9d3a6d94b055fda01b4c935020629585ec6" # v4.17.2

  name        = "${local.project_nodomain}-sg-lambda-config-set-processor"
  description = "Security group for config set processor lambda"
  vpc_id      = data.aws_vpc.core.id

  egress_cidr_blocks      = []
  egress_ipv6_cidr_blocks = []

  egress_prefix_list_ids = [
    data.aws_vpc_endpoint.dynamodb.prefix_list_id
  ]

  egress_with_cidr_blocks = [
    {
      from_port   = 443
      to_port     = 443
      protocol    = "tcp"
      description = "HTTPS to VPC"
      cidr_blocks = data.aws_vpc.core.cidr_block
    }
  ]
}

module "lambda_set_processor" {
  source = "./.terraform/modules/aws_modules/IDVH/lambda"

  env                = var.env
  product_name       = "onemail"
  idvh_resource_tier = "standard"

  name        = "${local.project_nodomain}-lambda-config-set-processor"
  description = "Lambda function responsible for processing config sets, triggered by SQS messages from both high and low priority queues"

  package_path       = "${path.module}/${var.lambda_set_processor.package_path}"
  lambda_policy_json = data.aws_iam_policy_document.set_processor_policy.json

  memory_size                    = 256
  reserved_concurrent_executions = var.lambda_set_processor.reserved_concurrent_executions
  environment_variables = {
    AWS_EMAIL_DB_TABLE               = data.aws_dynamodb_table.EmailStatusHistory.name
    AWS_EMAIL_DB_MESSAGE_ID_GSI      = local.gsis["gsi_provider_message_id_idx"].name
    AWS_CLOUDWATCH_METRICS_NAMESPACE = "${local.project_nodomain}-lambda-config-set-processor"
    SERVICE_PREFIX                   = "${local.project_nodomain}"
    NODE_ENV                         = "production"
    POWERTOOLS_LOG_LEVEL             = "DEBUG"
    SQS_HIGH_PRIORITY_QUEUE_URL      = data.aws_sqs_queue.high_priority.url
    SQS_LOW_PRIORITY_QUEUE_URL       = data.aws_sqs_queue.low_priority.url
    AWS_BLACKLIST_DB_TABLE           = data.aws_dynamodb_table.Blacklist.name

  }
  vpc_subnet_ids         = data.aws_subnets.private.ids
  vpc_security_group_ids = [module.security_group_lambda_set_processor.security_group_id]

  tags = module.tag_config.tags
}

resource "aws_lambda_event_source_mapping" "config_set_processor" {
  event_source_arn        = data.aws_sqs_queue.sqs_set_processor.arn
  function_name           = module.lambda_set_processor.lambda_function_arn
  function_response_types = ["ReportBatchItemFailures"]
  #scaling_config { maximum_concurrency = 8 } # To adjust based on expected load for high priority tasks
}

# Lambda Email Retention
data "aws_iam_policy_document" "email_retention_policy" {
  count = var.lambda_email_retention.enabled ? 1 : 0

  statement {
    sid = "ReadEmailStatusHistoryStream"
    actions = [
      "dynamodb:DescribeStream",
      "dynamodb:GetRecords",
      "dynamodb:GetShardIterator"
    ]
    resources = [data.aws_dynamodb_table.EmailStatusHistory.stream_arn]
  }

  statement {
    sid       = "ListDynamoDBStreams"
    actions   = ["dynamodb:ListStreams"]
    resources = ["*"] # ListStreams does not support resource-level permissions
  }

  statement {
    sid       = "QueryEmailsByRequestId"
    actions   = ["dynamodb:Query"]
    resources = ["${data.aws_dynamodb_table.EmailStatusHistory.arn}/index/${local.gsis["gsi_request_id_idx"].name}"]
  }

  statement {
    sid       = "DeleteEmailAttachments"
    actions   = ["s3:DeleteObject"]
    resources = ["${data.aws_s3_bucket.email_attachments.arn}/*"]
  }

  dynamic "statement" {
    for_each = local.dynamodb_kms_key_arn != null ? [local.dynamodb_kms_key_arn] : []

    content {
      actions = [
        "kms:Decrypt",
        "kms:Encrypt"
      ]

      resources = [statement.value]
    }
  }
}

module "security_group_lambda_email_retention" {
  count  = var.lambda_email_retention.enabled ? 1 : 0
  source = "git::https://github.com/terraform-aws-modules/terraform-aws-security-group.git?ref=a0abc9d3a6d94b055fda01b4c935020629585ec6" # v4.17.2

  name        = "${local.project_nodomain}-sg-lambda-email-retention"
  description = "Security group for email retention lambda"
  vpc_id      = data.aws_vpc.core.id

  egress_cidr_blocks      = []
  egress_ipv6_cidr_blocks = []
}

resource "aws_security_group_rule" "lambda_email_retention_egress" {
  for_each = var.lambda_email_retention.enabled ? {
    dynamodb = data.aws_vpc_endpoint.dynamodb.prefix_list_id
    s3       = data.aws_vpc_endpoint.s3[0].prefix_list_id
  } : {}

  type              = "egress"
  security_group_id = module.security_group_lambda_email_retention[0].security_group_id
  from_port         = 443
  to_port           = 443
  protocol          = "tcp"
  prefix_list_ids   = [each.value]
  description       = "HTTPS to ${each.key} gateway endpoint"
}

module "lambda_email_retention" {
  count  = var.lambda_email_retention.enabled ? 1 : 0
  source = "./.terraform/modules/aws_modules/IDVH/lambda"

  env                = var.env
  product_name       = "onemail"
  idvh_resource_tier = "standard"

  name        = "${local.project_nodomain}-lambda-email-retention"
  description = "Lambda function that deletes finalized email attachments, triggered by the EmailStatusHistory stream"

  package_path       = "${path.module}/${var.lambda_email_retention.package_path}"
  lambda_policy_json = data.aws_iam_policy_document.email_retention_policy[0].json

  memory_size                    = 256
  reserved_concurrent_executions = var.lambda_email_retention.reserved_concurrent_executions
  environment_variables = {
    AWS_EMAIL_DB_TABLE               = data.aws_dynamodb_table.EmailStatusHistory.name
    AWS_EMAIL_DB_REQUEST_ID_GSI      = local.gsis["gsi_request_id_idx"].name
    AWS_ATTACHMENTS_BUCKET           = data.aws_s3_bucket.email_attachments.bucket
    AWS_CLOUDWATCH_METRICS_NAMESPACE = "${local.project_nodomain}-lambda-email-retention"
    NODE_ENV                         = "production"
    POWERTOOLS_LOG_LEVEL             = "INFO"
    SERVICE_PREFIX                   = local.project_nodomain
  }
  vpc_subnet_ids         = data.aws_subnets.private.ids
  vpc_security_group_ids = [module.security_group_lambda_email_retention[0].security_group_id]

  tags = module.tag_config.tags
}

resource "aws_lambda_event_source_mapping" "email_retention" {
  count = var.lambda_email_retention.enabled ? 1 : 0

  event_source_arn  = data.aws_dynamodb_table.EmailStatusHistory.stream_arn
  function_name     = module.lambda_email_retention[0].lambda_function_arn
  enabled           = var.lambda_email_retention.stream_trigger_enabled
  starting_position = "LATEST"

  batch_size                     = var.lambda_email_retention.stream_batch_size
  maximum_retry_attempts         = var.lambda_email_retention.stream_maximum_retry_attempts
  maximum_record_age_in_seconds  = var.lambda_email_retention.stream_max_record_age_seconds
  bisect_batch_on_function_error = true
  function_response_types        = ["ReportBatchItemFailures"]

  # Only transitions into a final status with attachment keys trigger cleanup.
  filter_criteria {
    filter {
      pattern = jsonencode({
        eventName = ["MODIFY"]
        dynamodb = {
          NewImage = {
            status = { S = local.email_final_statuses }
            content = {
              M = {
                attachments = {
                  L = {
                    M = {
                      s3Key = { S = [{ exists = true }] }
                    }
                  }
                }
              }
            }
          }
          OldImage = { status = { S = [{ "anything-but" = local.email_final_statuses }] } }
        }
      })
    }
  }
}
