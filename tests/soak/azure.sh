#!/bin/bash
# Starts the one-week test on a small Azure server. Run it in Azure Cloud Shell
# (https://shell.azure.com, choose Bash):
#
#   bash azure.sh start     create the server and start the test
#   bash azure.sh status    show how it is going, or the result
#   bash azure.sh delete    delete the server and everything that belongs to it
set -euo pipefail
GROUP=sorokeep-soak
SIZE="${SIZE:-Standard_B2s}"

case "${1:-}" in
start)
    [ "$(az group exists --name $GROUP)" = false ] || { echo "It already exists. See: status, delete"; exit 1; }
    curl -fsSL https://raw.githubusercontent.com/TegoLabs/sorokeep/main/tests/soak/server.sh -o /tmp/soak-server.sh
    # Student subscriptions only allow some regions, so try until one works.
    for region in ${REGIONS:-westeurope northeurope uksouth francecentral swedencentral italynorth spaincentral polandcentral eastus eastus2 centralus westus2 southafricanorth}; do
        echo "Trying $region..."
        az group create --name $GROUP --location "$region" --output none 2>/dev/null || continue
        # No inbound ports: the test needs none, and status goes through Azure.
        if az vm create --resource-group $GROUP --name soak --image Ubuntu2404 --size "$SIZE" \
            --admin-username azureuser --generate-ssh-keys --nsg-rule NONE \
            --custom-data /tmp/soak-server.sh --output none 2>/tmp/soak-error; then
            echo "Started in $region. Check in about 10 minutes with: bash azure.sh status"
            exit 0
        fi
        grep -m1 -oE 'Message: .*|"message": "[^"]*"|\(.*\) .*' /tmp/soak-error || tail -2 /tmp/soak-error
        az group delete --name $GROUP --yes
    done
    echo "No region worked. The last error was:"
    cat /tmp/soak-error
    exit 1
    ;;
status)
    az vm run-command invoke --resource-group $GROUP --name soak --command-id RunShellScript \
        --scripts 'systemctl is-active soak; cat /var/lib/soak/report.md 2>/dev/null || { journalctl -u soak -n 15 --no-pager; tail -n 5 /var/lib/soak/daemon.log || tail -n 15 /var/log/cloud-init-output.log; }' \
        --query 'value[0].message' --output tsv
    ;;
delete)
    az group delete --name $GROUP --yes
    echo "Deleted."
    ;;
*)
    echo "Usage: bash azure.sh start|status|delete"
    exit 1
    ;;
esac
