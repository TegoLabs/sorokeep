# Sorokeep on AWS with Pulumi

```bash
npm install
pulumi stack init sorokeep
pulumi config set aws:region us-east-1
pulumi config set amiId <a current Ubuntu AMI>
pulumi up
```

`stack.ts` lists the other settings. To use the component in your own program, import `SorokeepDaemon` from `index.ts`.

It creates the same setup as `devops/terraform`. See [its README](../terraform/README.md) for adding contracts, the signing key and updating.
