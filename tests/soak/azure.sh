#!/bin/bash
# Starts the one-week test on a small Azure server. Run it in Azure Cloud Shell
# (https://shell.azure.com, choose Bash):
#
#   bash azure.sh start     create the server and start the test
#   bash azure.sh status    show how it is going, or the result
#   bash azure.sh restart   start the test again from zero, with the newest version
#   bash azure.sh delete    delete the server and everything that belongs to it
set -euo pipefail
GROUP=sorokeep-soak
# The branch or commit to test.
REF="${REF:-main}"
# Cheapest first. All are x64 with at least 2 GB of memory.
SIZES="${SIZES:-Standard_B1ms Standard_B2als_v2 Standard_B2s Standard_B2as_v2 Standard_B2s_v2 Standard_F2s_v2 Standard_D2as_v5 Standard_D2s_v3 Standard_D2as_v4 Standard_D2s_v5 Standard_D2s_v4 Standard_D2ads_v5 Standard_D2ds_v5 Standard_DS1_v2 Standard_D2as_v6 Standard_D2s_v6}"

case "${1:-}" in
start)
    [ "$(az group exists --name $GROUP)" = false ] || { echo "It already exists. See: status, restart, delete"; exit 1; }
    curl -fsSL "https://raw.githubusercontent.com/TegoLabs/sorokeep/$REF/tests/soak/server.sh" |
        sed "s|REF:-main|REF:-$REF|" > /tmp/soak-server.sh
    # Student subscriptions only allow some regions, and a policy lists them.
    allowed=$(az policy assignment list --query "[].parameters.listOfAllowedLocations.value[]" --output tsv 2>/dev/null || true)
    echo "Regions this subscription allows:" ${allowed:-not listed}
    for region in ${REGIONS:-${allowed:-spaincentral polandcentral southafricanorth}}; do
        echo "Looking for a server in $region (takes a minute)..."
        offered=$(az vm list-skus --location "$region" --resource-type virtualMachines \
            --query '[?length(restrictions)==`0`].name' --output tsv 2>/dev/null || true)
        az group create --name $GROUP --location "$region" --output none || continue
        for size in $SIZES; do
            grep -qx "$size" <<<"$offered" || continue
            echo "  Trying $size"
            # No inbound ports: the test needs none, and status goes through Azure.
            if az vm create --resource-group $GROUP --name soak --image Ubuntu2404 --size "$size" \
                --admin-username azureuser --generate-ssh-keys --nsg-rule NONE \
                --custom-data /tmp/soak-server.sh --output none 2>/tmp/soak-error; then
                echo "Started a $size in $region. Check in about 10 minutes with: bash azure.sh status"
                exit 0
            fi
            grep -oE 'Code: [A-Za-z]+' /tmp/soak-error | grep -v InvalidTemplate | sort -u | sed 's/^/    /' || true
        done
        az group delete --name $GROUP --yes
    done
    echo "No server was available. The last error was:"
    grep -E 'Code:|Message:' /tmp/soak-error 2>/dev/null || echo "no size on the list is offered"
    exit 1
    ;;
status)
    az vm run-command invoke --resource-group $GROUP --name soak --command-id RunShellScript \
        --scripts 'systemctl is-active soak; cat /var/lib/soak/report.md 2>/dev/null || { journalctl -u soak -n 15 --no-pager; tail -n 5 /var/lib/soak/daemon.log || tail -n 15 /var/log/cloud-init-output.log; }' \
        --query 'value[0].message' --output tsv
    ;;
restart)
    echo "Installing the newest version. This takes a few minutes..."
    az vm run-command invoke --resource-group $GROUP --name soak --command-id RunShellScript \
        --scripts "systemctl stop soak; rm -rf /var/lib/soak; curl -fsSL https://raw.githubusercontent.com/TegoLabs/sorokeep/$REF/tests/soak/server.sh -o /tmp/server.sh && REF=$REF bash /tmp/server.sh 2>&1 | tail -n 15" \
        --query 'value[0].message' --output tsv
    ;;
delete)
    az group delete --name $GROUP --yes
    echo "Deleted."
    ;;
*)
    echo "Usage: bash azure.sh start|status|restart|delete"
    exit 1
    ;;
esac
