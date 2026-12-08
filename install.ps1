[CmdletBinding()]
param(
    [string]$MagpiePath,
    [string]$ProviderId
)

$ErrorActionPreference = 'Stop'

try {
    if ($PSBoundParameters.ContainsKey('ProviderId') -and [string]::IsNullOrWhiteSpace($ProviderId)) {
        throw 'ProviderId must not be empty. Omit it to choose providers in the plugin page.'
    }
    if ([string]::IsNullOrWhiteSpace($MagpiePath)) {
        $command = Get-Command magpie -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $command) {
            throw 'Magpie was not found. Install it or pass -MagpiePath with the full path to magpie.com or magpie.exe.'
        }
        $MagpiePath = $command.Source
    }

    $MagpiePath = (Resolve-Path -LiteralPath $MagpiePath -ErrorAction Stop).ProviderPath
    if (-not (Test-Path -LiteralPath $MagpiePath -PathType Leaf)) {
        throw 'MagpiePath must point to the Magpie executable.'
    }

    & $MagpiePath plugin add 'github:gungod-99/magpie-xingchi-session-reset#v0.4.0'
    if ($LASTEXITCODE -ne 0) {
        throw "Magpie plugin installation failed (exit $LASTEXITCODE)."
    }

    if ($PSBoundParameters.ContainsKey('ProviderId')) {
        $options = @{
            all = $false
            rules = @(@{
                providerId = $ProviderId
                enabled = $true
                maxModelTurns = 80
                keepRecentModelTurns = 24
                dropReasoning = $true
            })
            diagnostics = $false
        } | ConvertTo-Json -Compress
        if ($PSVersionTable.PSVersion.Major -lt 7 -or
            ($PSVersionTable.PSVersion.Major -eq 7 -and $PSVersionTable.PSVersion.Minor -lt 3) -or
            $PSNativeCommandArgumentPassing -eq 'Legacy') {
            $options = $options.Replace('"', '\"')
        }
        & $MagpiePath plugin options 'xingchi-session-reset' $options
        if ($LASTEXITCODE -ne 0) {
            throw "The plugin was installed, but provider configuration failed (exit $LASTEXITCODE)."
        }
    }

    $null = & $MagpiePath plugin list --json
    if ($LASTEXITCODE -ne 0) {
        throw "The plugin was installed, but listing plugins failed (exit $LASTEXITCODE)."
    }
    Write-Output 'Installed xingchi-session-reset. Open Magpie > Plugins > Conversation history, then choose a provider, adjust the rule, and save. Existing plugin options are preserved unless -ProviderId is passed.'
} catch {
    Write-Error $_
    exit 1
}
