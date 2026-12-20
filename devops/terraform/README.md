# Sorokeep on AWS

One server that builds and runs the daemon, and a separate disk for its database. `devops/pulumi` creates the same setup.

```bash
terraform init
terraform apply -var ami_id=<a current Ubuntu AMI>
```

The setup script runs on first boot and takes several minutes. To add a contract, open a shell on the server. This needs no SSH, only the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html):

```bash
aws ssm start-session --target "$(terraform output -raw instance_id)"
sudo tail /var/log/cloud-init-output.log     # setup progress
sudo docker exec sorokeep node /app/dist/index.js watch <CONTRACT_ID> --network testnet
```

## Signing key

Store the key in AWS Secrets Manager and pass `-var aws_secrets_manager_arn=<ARN>`. The daemon receives it as `STELLAR_SECRET_KEY`, so use `guard <CONTRACT_ID> --auto-extend --keypair-env STELLAR_SECRET_KEY`. Without it, sorokeep only watches and alerts.

## Updating

Set `sorokeep_ref` to the new version's full commit SHA and apply. The server is replaced and the disk with the database moves to the new one. Monitoring pauses for a few minutes.

**Coming from a version without the separate disk:** the database is on the server that is about to be replaced. Copy it off first with `sorokeep db export`, and import it on the new server.

`terraform destroy` deletes the disk too.
