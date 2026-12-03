# --- BOUNCE RATE ALARM (> 5%) ---
resource "aws_cloudwatch_metric_alarm" "bounce_rate_per_tenant" {
  for_each            = local.tenants
  alarm_name          = "SES-High-Bounce-Rate-${each.key}"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = "1"
  metric_name         = "Reputation.BounceRate"
  namespace           = "AWS/SES"
  period              = "300"
  statistic           = "Average"
  threshold           = "0.05" # 5%
  alarm_description   = "The bounce rate for tenant ${each.key} has exceeded 5%."
  alarm_actions       = local.alarm_actions
  treat_missing_data  = "notBreaching"

  dimensions = {
    ConfigurationSet = each.value.configuration_set_name
  }
}

# --- COMPLAINT RATE ALARM (> 0.1%) ---
resource "aws_cloudwatch_metric_alarm" "complaint_rate_per_tenant" {
  for_each            = local.tenants
  alarm_name          = "SES-High-Complaint-Rate-${each.key}"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = "1"
  metric_name         = "Reputation.ComplaintRate"
  namespace           = "AWS/SES"
  period              = "300"
  statistic           = "Average"
  threshold           = "0.001" # 0.1%
  alarm_description   = "The complaint rate (spam) for tenant ${each.key} has exceeded 0.1%."
  alarm_actions       = local.alarm_actions
  treat_missing_data  = "notBreaching"

  dimensions = {
    ConfigurationSet = each.value.configuration_set_name
  }
}

# --- BOUNCE RATE WARNING (> 2%) ---
resource "aws_cloudwatch_metric_alarm" "bounce_rate_warning_per_tenant" {
  for_each            = local.tenants
  alarm_name          = "SES-Warning-Bounce-Rate-${each.key}"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = "1"
  metric_name         = "Reputation.BounceRate"
  namespace           = "AWS/SES"
  period              = "300"
  statistic           = "Average"
  threshold           = "0.02" # 2%
  alarm_description   = "Warning: the bounce rate for tenant ${each.key} has exceeded 2%."
  alarm_actions       = local.alarm_actions
  treat_missing_data  = "notBreaching"

  dimensions = {
    ConfigurationSet = each.value.configuration_set_name
  }
}
