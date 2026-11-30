# general
prefix                 = "oml"
env_short              = "p"
env                    = "prod"
domain                 = "onemail_com"
location               = "eu-central-1"
location_short         = "euc1"
aws_region             = "eu-central-1"
ses_deed_parent_region = "eu-south-1"

ses_subscription_management = {
  enabled            = false
  contact_list_name  = "onemail-contact-list"
  topic_name         = "it-wallet"
  topic_display_name = "Aggiornamenti IT Wallet"
  topic_description  = "Aggiornamenti e comunicazioni relative a IT Wallet"
}

# ECS Cluster
enable_container_insights = true

sqs_set_processor_delay_enabled = true

# Email retention (attachments bucket lifecycle)
email_retention = {
  enabled                     = true
  attachments_expiration_days = 7
}
