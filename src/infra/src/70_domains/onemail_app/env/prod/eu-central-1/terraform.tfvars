# general
prefix                            = "oml"
env_short                         = "p"
env                               = "prod"
domain                            = "onemail_app"
location                          = "eu-central-1"
location_short                    = "euc1"
aws_region                        = "eu-central-1"
excluded_domains_regex            = "^[^@\\s]+@(?:(?:pec|cert)\\.[^@\\s]+|legalmail\\.it|postecert\\.it|arubapec\\.it|mypec\\.eu|gigapec\\.it|postecertifica\\.it|sicurezzapostale\\.it|namirialpec\\.it|spidmail\\.it|[^@\\s]+\\.(?:test|example)|example\\.(?:com|net|org))$"
ses_multi_region_endpoint_enabled = true
ses_regions                       = ["eu-south-1", "eu-central-1"]

ses_subscription_management = {
  enabled           = false
  contact_list_name = "onemail-contact-list"
  topic_name        = "it-wallet"
}

# API Gateway
api_gateway_deployment_version = "1.0.0"
api_gateway_usage_plan_throttle = {
  burst_limit = 1000
  rate_limit  = 200
}

# ECS Service
ecs_service_image_name        = "core"
ecs_service_image_version     = "latest" #Temporary version to test ECS Service
deploy_role_github_repository = "pagopa/onemail"
email_retention_days          = 60

# Lambda Sender
lambda_sender = {
  package_path                   = "lambda/hello-nodejs/hello-nodejs.zip"
  reserved_concurrent_executions = -1 #Set based on expected load, Use -1 for unlimited concurrency for now
}

#Lambda Config Set Processor
lambda_set_processor = {
  package_path                   = "lambda/hello-nodejs/hello-nodejs.zip"
  reserved_concurrent_executions = -1 #Set based on expected load, Use -1 for unlimited concurrency for now
}

#Lambda Email Retention
lambda_email_retention = {
  enabled                        = true
  reserved_concurrent_executions = 5
}
