variable "aws_region" {
  type        = string
  description = "AWS region."
}

variable "prefix" {
  type        = string
  description = "Prefix for resource names."
  validation {
    condition     = length(var.prefix) <= 6
    error_message = "Max length is 6 characters."
  }
}

variable "env" {
  type        = string
  description = "Environment."
}

variable "env_short" {
  type        = string
  description = "Short environment identifier."
  validation {
    condition     = length(var.env_short) <= 1
    error_message = "Max length is 1 character."
  }
}

variable "location" {
  type        = string
  description = "Location or region name."
}

variable "location_short" {
  type        = string
  description = "Location short like eg: neu, weu."
}

variable "domain" {
  type        = string
  description = "Domain name."
  validation {
    condition     = length(var.domain) <= 12
    error_message = "Max length is 12 characters"
  }
}

# DynamoDB tables configuration
variable "dynamodb_tables" {
  type = map(object({
    table_name = string
    hash_key   = string
    range_key  = optional(string)
    attributes = list(object({
      name = string
      type = string
    }))
    billing_mode                   = optional(string)
    point_in_time_recovery_enabled = optional(bool)
    stream_enabled                 = optional(bool)
    stream_view_type               = optional(string)
    ttl_enabled                    = optional(bool)
    ttl_attribute_name             = optional(string)
    deletion_protection_enabled    = optional(bool)
    create_kms_key                 = optional(bool)
    kms_alias                      = optional(string)
    server_side_encryption_enabled = optional(bool)
    replication_enabled            = optional(bool)
    global_secondary_indexes = optional(list(object({
      name            = string
      hash_key        = string
      projection_type = string
    })))
    replica_regions = optional(list(object({
      region_name = string
      kms_key_arn = optional(string)
    })))
  }))
  description = "Map of DynamoDB table configurations keyed by logical table name."
  default     = {}
}

# ECS Cluster configuration
variable "enable_container_insights" {
  type = bool
}

variable "dns_zone_name" {
  type        = string
  description = "Name of the DNS hosted zone. For prod: 'onemail.pagopa.it', for dev/uat: subdomain will be automatically prefixed."
  default     = "onemail.pagopa.it"
}

variable "template_github_repository" {
  type        = string
  description = "GitHub repository allowed to publish and retire SES templates through protected environments."
  default     = "pagopa/onemail-template"
}

variable "template_github_oidc_subject_prefix" {
  type        = string
  description = "GitHub OIDC subject prefix, including repo: and immutable owner/repository IDs when enabled. Defaults to the name-based repository prefix when null."
  default     = null
}

variable "secondary_aws_region" {
  type        = string
  description = "Secondary AWS region used by the SES multi-region endpoint."
  default     = null
}

variable "create_ses_multi_region_endpoint" {
  type        = bool
  description = "Whether to manage the SES multi-region endpoint in this region. Enable it only in the primary prod region after the secondary regional SES resources are in place."
  default     = false
}

variable "ses_deed_parent_region" {
  type        = string
  description = "Parent region for DEED replica SES identities. Leave null in the parent region."
  default     = null
}

# Keep in sync with the same variable in onemail_app (and its tfvars).
variable "ses_subscription_management" {
  type = object({
    enabled            = bool
    contact_list_name  = string
    topic_name         = string
    topic_display_name = string
    topic_description  = optional(string)
  })
  description = "SES contact list and campaign topic configuration, enabled or disabled together."

  validation {
    condition     = !var.ses_subscription_management.enabled || length(trimspace(var.ses_subscription_management.topic_name)) > 0
    error_message = "The SES contact list topic name must not be empty when subscription management is enabled."
  }

  validation {
    condition     = !var.ses_subscription_management.enabled || length(trimspace(var.ses_subscription_management.topic_display_name)) > 0
    error_message = "The SES contact list topic display name must not be empty when subscription management is enabled."
  }
}

variable "sqs_set_processor_delay_enabled" {
  type        = bool
  description = "Whether to enable the delay for the SQS set processor queue."
  default     = false
}

variable "email_retention" {
  type = object({
    enabled                                = bool
    attachments_expiration_days            = optional(number, 7)
    attachments_noncurrent_expiration_days = optional(number, 1)
  })
  description = "Email retention resources owned by this domain: the attachments bucket lifecycle safety net."
  default = {
    enabled = false
  }

  validation {
    condition     = var.email_retention.attachments_expiration_days > 0 && var.email_retention.attachments_noncurrent_expiration_days > 0
    error_message = "Attachment expiration days must be greater than 0."
  }
}
