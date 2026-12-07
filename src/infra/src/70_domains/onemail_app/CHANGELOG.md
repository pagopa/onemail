# infra-domains-onemail-app

## 1.26.3

### Patch Changes

- 88b80c5: Campaign subscription management

## 1.26.2

### Patch Changes

- 73d8db8: enable email retention for prod and uat

## 1.26.1

### Patch Changes

- 0ba5b7f: Email retention improvement

## 1.26.0

### Minor Changes

- 16d251c: feat: add template lifecycle

## 1.25.5

### Patch Changes

- 900873d: new email retention lambda

## 1.25.4

### Patch Changes

- 52a12e1: parametrize excluded domain var
- 9650858: handle missing email record and fix lambda event partial failure

## 1.25.3

### Patch Changes

- 552f38e: add infra lamba blacklist sync
- c2bc009: add blacklist checks in ecs dispatcher, update put blacklist obj in lambda set processor
- 02929e9: remove lambda aligner conf

## 1.25.2

### Patch Changes

- 8dd0a49: add blacklist table

## 1.25.1

### Patch Changes

- f6af5ea: avoid pec recipents emails

## 1.25.0

### Minor Changes

- 0f4a26a: add s3 attchments buckets and permission to lambda and ecs

## 1.24.0

### Minor Changes

- 6624cc4: Setup SES Multi region

## 1.23.0

### Minor Changes

- b42ae42: Fix ApiGtw resource policy

## 1.22.0

### Minor Changes

- 39618f7: Setup Onemail app in secondary region

## 1.21.0

### Minor Changes

- 4be5377: Ses identity creation env based

## 1.20.0

### Minor Changes

- 18e025f: Terraform modules version pinning and script symlink

## 1.19.0

### Minor Changes

- c029e54: Setup DynamoDB global tables and kms replica

## 1.18.0

### Minor Changes

- c16a539: refactor provider_message_id references

## 1.17.0

### Minor Changes

- cd262f4: add authentication

## 1.16.0

### Minor Changes

- 9b7144b: Align SES configuration between envs

## 1.15.0

### Minor Changes

- e3aefad: refactor config-set-processor to implement retry scheduling handled by ses

## 1.14.1

### Patch Changes

- 869c0be: fix processor input validation and remove duplicate env var

## 1.14.0

### Minor Changes

- 0a10a3e: Update metrics handling

## 1.13.0

### Minor Changes

- d35259a: Remove env from tenant and config-set name

## 1.12.0

### Minor Changes

- 36d6594: Add Env vars to lambda config set processor and fix eventbridge rule

## 1.11.0

### Minor Changes

- dad8f85: Lambda IAM policy condition config-set deletion

## 1.10.0

### Minor Changes

- 1002add: Retry Policy Configuration

## 1.9.0

### Minor Changes

- fd7b3ac: Shared tenants json file and env vars for ECS and Lambda

## 1.8.1

### Patch Changes

- ea67eaf: Align AWS OpenAPI and API Gateway template synchronization script.

## 1.8.0

### Minor Changes

- 15d1b96: DynamoDB gsi for sesMessageId and SES ConfigurationSet event destination

## 1.7.1

### Patch Changes

- 7a2ec16: user http_proxy instead http for integration requests

## 1.7.0

### Minor Changes

- 4e6a558: Lambda Sender egress rule

## 1.6.0

### Minor Changes

- 0c893fd: SES VPC endpoint and fix Lambda permissions

## 1.5.0

### Minor Changes

- 00e8135: KMS permissions ECS and Lambda

## 1.4.0

### Minor Changes

- 0240cd5: Adding kms permissions for ecs and lambda

## 1.3.0

### Minor Changes

- e74abf3: AWS SES configuration and DNS records creation

## 1.2.0

### Minor Changes

- e19ea7d: Lambda and Ecs dynamodb permissions

## 1.1.1

### Patch Changes

- fe201cd: update terraform lock with linux platform and dx dev container template

## 1.1.0

### Minor Changes

- 1e8b22d: ApiGtw custom domain

## 1.0.1

### Patch Changes

- 885b433: Openapi api gtw
