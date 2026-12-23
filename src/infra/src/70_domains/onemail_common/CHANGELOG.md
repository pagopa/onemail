# infra-domains-onemail-common

## 1.25.7

### Patch Changes

- 88b80c5: Campaign subscription management

## 1.25.6

### Patch Changes

- 316e2a9: add delay in sqs config-set-processor milano

## 1.25.5

### Patch Changes

- 0ed24cf: update om-template role resources

## 1.25.4

### Patch Changes

- 73d8db8: enable email retention for prod and uat

## 1.25.3

### Patch Changes

- bfb7a24: add statement om-template tenants check

## 1.25.2

### Patch Changes

- c6fff9a: Align dispatcher code with new TemplateRegistry pk

## 1.25.1

### Patch Changes

- cb90389: TemplateRegistry pk renaming

## 1.25.0

### Minor Changes

- df280a9: feat: add immutable oidc claims for prod envs

## 1.24.3

### Patch Changes

- 4419289: fix resource getTenant

## 1.24.2

### Patch Changes

- a0137ab: fix oidc subject

## 1.24.1

### Patch Changes

- e745dce: set correct aws region

## 1.24.0

### Minor Changes

- 16d251c: feat: add template lifecycle

## 1.23.1

### Patch Changes

- 900873d: new email retention lambda

## 1.23.0

### Minor Changes

- bfcc99a: Set sqs-set-processor delay for consistency

## 1.22.3

### Patch Changes

- 552f38e: add infra lamba blacklist sync
- c2bc009: add blacklist checks in ecs dispatcher, update put blacklist obj in lambda set processor
- 02929e9: remove lambda aligner conf

## 1.22.2

### Patch Changes

- 8dd0a49: add blacklist table

## 1.22.1

### Patch Changes

- 7afe555: add tls tenant config option and add starttls error and mail loop to no retryable softbounce

## 1.22.0

### Minor Changes

- 0f4a26a: add s3 attchments buckets and permission to lambda and ecs

## 1.21.0

### Minor Changes

- 6dcdff1: Config Dedicated IP for SES

## 1.20.1

### Patch Changes

- 95bba61: remove ses click tracking

## 1.20.0

### Minor Changes

- c59ea0b: Secondary region ses identity fix

## 1.19.0

### Minor Changes

- 6624cc4: Setup SES Multi region

## 1.18.0

### Minor Changes

- a767c06: SES Identity deed setup

## 1.17.0

### Minor Changes

- 9b28052: SES Multi-region configuration

## 1.16.0

### Minor Changes

- 633c2ef: Deploy lambda eu-central roles and s3 code bucket

## 1.15.0

### Minor Changes

- 4be5377: Ses identity creation env based

## 1.14.0

### Minor Changes

- 18e025f: Terraform modules version pinning and script symlink

## 1.13.1

### Patch Changes

- 0d2fad2: add rendering failure event ses and no retryable soft bounces

## 1.13.0

### Minor Changes

- c029e54: Setup DynamoDB global tables and kms replica
- c029e54: Global Tables and kms replica

## 1.12.0

### Minor Changes

- 20de9a8: AWS DynamoDB delete protection enabling

## 1.11.0

### Minor Changes

- ae6a79d: refactor sesMessageId to providerMessageId to make it agnostic to the provider used to send emails

## 1.10.0

### Minor Changes

- cd262f4: add authentication

## 1.9.0

### Minor Changes

- 9b7144b: Align SES configuration between envs

## 1.8.0

### Minor Changes

- ec483b4: Matched Event SES removal and Scheduler VPC Endpoint add

## 1.7.0

### Minor Changes

- d35259a: Remove env from tenant and config-set name

## 1.6.0

### Minor Changes

- 36d6594: Add Env vars to lambda config set processor and fix eventbridge rule

## 1.5.0

### Minor Changes

- fd7b3ac: Shared tenants json file and env vars for ECS and Lambda

## 1.4.0

### Minor Changes

- 402d456: AWS SES Tenants configuration

## 1.3.0

### Minor Changes

- ebaa5d4: Sqs visibility timeout to 60s

## 1.2.0

### Minor Changes

- 15d1b96: DynamoDB gsi for sesMessageId and SES ConfigurationSet event destination

## 1.1.2

### Patch Changes

- 2df41d4: standardize DynamoDB attribute names and hash keys

## 1.1.1

### Patch Changes

- 9d54f9f: Make SES DKIM DNS CNAME records region-specific

## 1.1.0

### Minor Changes

- e74abf3: AWS SES configuration and DNS records creation
