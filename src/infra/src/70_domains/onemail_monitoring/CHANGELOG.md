# infra-domains-onemail-monitoring

## 1.14.5

### Patch Changes

- dd629e7: Add infrastructure metrics and an SES account link to campaign dashboards.

## 1.14.4

### Patch Changes

- d7a3ff0: add ses bounce rate warning alarm at 2%

## 1.14.3

### Patch Changes

- 4745d93: remove action hb and max retry sb

## 1.14.2

### Patch Changes

- 73d8db8: enable email retention for prod and uat

## 1.14.1

### Patch Changes

- 0ba5b7f: Email retention improvement

## 1.14.0

### Minor Changes

- 16d155c: Fix query for view metrics

## 1.13.0

### Minor Changes

- 1755241: Cloudwatch metrics archiver feature

## 1.12.4

### Patch Changes

- 900873d: new email retention lambda

## 1.12.3

### Patch Changes

- d0e10ad: increase alarm threashold

## 1.12.2

### Patch Changes

- 552f38e: add infra lamba blacklist sync
- 02929e9: remove lambda aligner conf

## 1.12.1

### Patch Changes

- 2043124: Sanitize CloudWatch dashboard metric ids for tenant keys that contain hyphens.

## 1.12.0

### Minor Changes

- f26dfd7: Setup alarms on secondary region

## 1.11.1

### Patch Changes

- 46a05a5: add tenantname and clientid dimensions, add alarm and dashboards

## 1.11.0

### Minor Changes

- 4be5377: Ses identity creation env based

## 1.10.0

### Minor Changes

- 18e025f: Terraform modules version pinning and script symlink

## 1.9.1

### Patch Changes

- 6905e55: Add alarms, dashboards and remove unused metric

## 1.9.0

### Minor Changes

- fa6eca6: Fix Namespace for ecs alarm and set notBreaching for SES alarms

## 1.8.0

### Minor Changes

- 9dc767e: Set correct dimensions for alarms related to Tenant and ConfigSet

## 1.7.0

### Minor Changes

- 03a4efd: Custom Metrics Alarms

## 1.6.0

### Minor Changes

- 21ffc0e: Overall Cloudwatch Dashboard Configuration

## 1.5.0

### Minor Changes

- 9a84c45: Setup Infra Alarms

## 1.4.1

### Patch Changes

- fd66f49: Chore: update some description

## 1.4.0

### Minor Changes

- cd262f4: add authentication

## 1.3.0

### Minor Changes

- 9b7144b: Align SES configuration between envs

## 1.2.0

### Minor Changes

- d666a60: SES Virtual Deliverability Manager Setup

## 1.1.0

### Minor Changes

- 925e2f8: SES Alarm Setup
