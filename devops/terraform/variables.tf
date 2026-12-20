variable "aws_region" {
  description = "AWS region"
  type        = string
  default     = "us-east-1"
}

variable "ci_dry_run" {
  description = "Enable to skip AWS API checks during CI plan dry-runs"
  type        = bool
  default     = false
}

variable "ami_id" {
  description = "AMI ID for the EC2 instance"
  type        = string
}

variable "instance_type" {
  description = "EC2 instance type"
  type        = string
  default     = "t3.micro"
}

variable "availability_zone" {
  description = "Zone for the server and its data disk (default: zone a of aws_region)"
  type        = string
  default     = ""
}

variable "data_volume_size" {
  description = "Size of the disk that holds the database, in GiB"
  type        = number
  default     = 2
}

variable "network" {
  description = "Soroban network to monitor"
  type        = string
  default     = "testnet"
}

variable "rpc_url" {
  description = "Custom RPC URL (optional)"
  type        = string
  default     = ""
}

variable "poll_interval" {
  description = "Polling interval in milliseconds"
  type        = number
  default     = 300000
}

variable "secret_key_env" {
  description = "Environment variable name containing the Stellar secret key"
  type        = string
  default     = "STELLAR_SECRET_KEY"
}

variable "aws_secrets_manager_arn" {
  description = "AWS Secrets Manager ARN to fetch the secret key from (optional)"
  type        = string
  default     = ""
}

variable "sorokeep_ref" {
  description = "Full commit SHA of TegoLabs/sorokeep to build (default: the first commit with protocol 30 support and the fixes listed in CHANGELOG.md). Tags and branches are rejected because they can be moved."
  type        = string
  default     = "8a0ed00852d9406f532335069e08ea676dd2a2e2"

  validation {
    condition     = can(regex("^[0-9a-f]{40}$", var.sorokeep_ref))
    error_message = "The sorokeep_ref value must be a full 40-character commit SHA."
  }
}

variable "ssh_cidr_blocks" {
  description = "CIDR blocks allowed to reach SSH. Empty (the default) leaves port 22 closed."
  type        = list(string)
  default     = []
}
