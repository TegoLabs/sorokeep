terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region                      = var.aws_region
  skip_credentials_validation = var.ci_dry_run
  skip_requesting_account_id  = var.ci_dry_run
  skip_metadata_api_check     = var.ci_dry_run
}

resource "aws_security_group" "sorokeep_sg" {
  name_prefix = "sorokeep-daemon-sg-"
  description = "Security group for Sorokeep daemon"

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  # Port 22 stays closed unless ssh_cidr_blocks is set.
  dynamic "ingress" {
    for_each = length(var.ssh_cidr_blocks) > 0 ? [1] : []
    content {
      from_port   = 22
      to_port     = 22
      protocol    = "tcp"
      cidr_blocks = var.ssh_cidr_blocks
    }
  }
}

resource "aws_iam_role" "sorokeep_role" {
  name = "sorokeep-daemon-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = { Service = "ec2.amazonaws.com" }
      }
    ]
  })
}

# Lets you open a shell with `aws ssm start-session`, without SSH.
resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.sorokeep_role.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "secrets_manager_policy" {
  count  = var.aws_secrets_manager_arn != "" ? 1 : 0
  name   = "sorokeep-secrets-policy"
  role   = aws_iam_role.sorokeep_role.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = var.aws_secrets_manager_arn
      }
    ]
  })
}

resource "aws_iam_instance_profile" "sorokeep_profile" {
  name = "sorokeep-daemon-profile"
  role = aws_iam_role.sorokeep_role.name
}

locals {
  availability_zone = var.availability_zone != "" ? var.availability_zone : "${var.aws_region}a"
}

resource "aws_ebs_volume" "data" {
  availability_zone = local.availability_zone
  size              = var.data_volume_size
  type              = "gp3"
  encrypted         = true

  tags = {
    Name = "sorokeep-data"
  }
}

resource "aws_volume_attachment" "data" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.data.id
  instance_id                    = aws_instance.sorokeep_daemon.id
  stop_instance_before_detaching = true
}

resource "aws_instance" "sorokeep_daemon" {
  ami           = var.ami_id
  instance_type = var.instance_type

  iam_instance_profile   = aws_iam_instance_profile.sorokeep_profile.name
  vpc_security_group_ids = [aws_security_group.sorokeep_sg.id]
  availability_zone      = local.availability_zone

  # The script runs on first boot only, so a new version needs a new server.
  user_data_replace_on_change = true

  user_data = templatefile("${path.module}/user_data.sh.tpl", {
    network                 = var.network
    rpc_url                 = var.rpc_url
    poll_interval           = var.poll_interval
    secret_key_env          = var.secret_key_env
    aws_secrets_manager_arn = var.aws_secrets_manager_arn
    sorokeep_ref            = var.sorokeep_ref
    data_volume_id          = aws_ebs_volume.data.id
  })

  tags = {
    Name = "sorokeep-daemon"
  }
}
