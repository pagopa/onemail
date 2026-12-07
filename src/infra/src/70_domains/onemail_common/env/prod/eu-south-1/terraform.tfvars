# general
prefix                           = "oml"
env_short                        = "p"
env                              = "prod"
domain                           = "onemail_com"
location                         = "eu-south"
location_short                   = "eus1"
aws_region                       = "eu-south-1"
secondary_aws_region             = "eu-central-1"
create_ses_multi_region_endpoint = true
sqs_set_processor_delay_enabled  = true

ses_subscription_management = {
  enabled            = false
  contact_list_name  = "onemail-contact-list"
  topic_name         = "it-wallet"
  topic_display_name = "Aggiornamenti IT Wallet"
  topic_description  = "Aggiornamenti e comunicazioni relative a IT Wallet"
}

template_github_oidc_subject_prefix = "repo:pagopa@57742367/onemail-template@1416789213"

# DynamoDB configuration for prod
dynamodb_tables = {
  template = {
    table_name                     = "TemplateRegistry"
    hash_key                       = "templateName"
    billing_mode                   = "PAY_PER_REQUEST"
    point_in_time_recovery_enabled = true
    stream_enabled                 = true
    stream_view_type               = "NEW_AND_OLD_IMAGES"
    ttl_enabled                    = false
    deletion_protection_enabled    = true
    replication_enabled            = true
    create_kms_key                 = true
    kms_alias                      = "/dynamodb/template"
    server_side_encryption_enabled = true
    attributes                     = [{ name = "templateName", type = "S" }]
    global_secondary_indexes       = []
    replica_regions                = [{ region_name = "eu-central-1" }]
  }
  email_status_history = {
    table_name                     = "EmailStatusHistory"
    hash_key                       = "emailId"
    billing_mode                   = "PAY_PER_REQUEST"
    point_in_time_recovery_enabled = true
    stream_enabled                 = true
    stream_view_type               = "NEW_AND_OLD_IMAGES"
    ttl_enabled                    = true
    ttl_attribute_name             = "expiration_time"
    replication_enabled            = true
    create_kms_key                 = true
    kms_alias                      = "/dynamodb/emailstatushistory"
    server_side_encryption_enabled = true
    deletion_protection_enabled    = true
    attributes = [
      {
        name = "emailId"
        type = "S"
      },
      {
        name = "requestId"
        type = "S"
      },
      {
        name = "providerMessageId"
        type = "S"
      }
    ]
    global_secondary_indexes = [
      {
        name            = "gsi_request_id_idx"
        hash_key        = "requestId"
        projection_type = "ALL"
      },
      {
        name            = "gsi_provider_message_id_idx"
        hash_key        = "providerMessageId"
        projection_type = "ALL"
      }
    ]
    replica_regions = [
      {
        region_name = "eu-central-1"
      }
    ]
  }
  tenant_config = {
    table_name                     = "TenantConfig"
    hash_key                       = "clientId"
    billing_mode                   = "PAY_PER_REQUEST"
    point_in_time_recovery_enabled = true
    stream_enabled                 = true
    stream_view_type               = "NEW_AND_OLD_IMAGES"
    ttl_attribute_name             = "expiration_time"
    replication_enabled            = true
    create_kms_key                 = true
    kms_alias                      = "/dynamodb/tenantconfig"
    server_side_encryption_enabled = true
    deletion_protection_enabled    = true
    attributes = [
      {
        name = "clientId"
        type = "S"
      },
      {
        name = "tenantName"
        type = "S"
      }
    ]
    global_secondary_indexes = [
      {
        name            = "gsi_tenant_name_idx"
        hash_key        = "tenantName"
        projection_type = "ALL"
      }
    ]
    replica_regions = [
      {
        region_name = "eu-central-1"
      }
    ]
  }
  blacklist = {
    table_name                     = "EmailBlacklist"
    hash_key                       = "emailAddress"
    billing_mode                   = "PAY_PER_REQUEST"
    point_in_time_recovery_enabled = true
    stream_enabled                 = true
    stream_view_type               = "NEW_AND_OLD_IMAGES"
    replication_enabled            = true
    create_kms_key                 = true
    kms_alias                      = "/dynamodb/blacklist"
    server_side_encryption_enabled = true
    deletion_protection_enabled    = true
    attributes = [
      {
        name = "emailAddress"
        type = "S"
      }
    ]
    replica_regions = [
      {
        region_name = "eu-central-1"
      }
    ]
  }
}

# ECS Cluster
enable_container_insights = true

# Email retention (attachments bucket lifecycle)
email_retention = {
  enabled                     = true
  attachments_expiration_days = 7
}
