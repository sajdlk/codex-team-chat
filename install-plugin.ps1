$ErrorActionPreference = 'Stop'
$panelUrl = [uri](Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '.data\panel-url'))
if ($panelUrl.Scheme -ne 'http' -or $panelUrl.Host -ne '127.0.0.1' -or $panelUrl.AbsolutePath -cnotmatch '^/[a-f0-9]{48}/$') {
    throw '本地群聊地址无效。先运行 npm start。'
}
$endpoint = [uri]::new($panelUrl, 'mcp').AbsoluteUri
$market = Join-Path $PSScriptRoot '.data\marketplace'
$manifestFolder = Join-Path $market '.agents\plugins'
$pluginFolder = Join-Path $market 'plugins\codex-team-chat'
$pluginManifest = Join-Path $pluginFolder '.codex-plugin'
New-Item -ItemType Directory -Force -Path $manifestFolder, $pluginManifest | Out-Null
$encoding = [System.Text.UTF8Encoding]::new($false)
function Write-JsonFile($Path, $Value) {
    [System.IO.File]::WriteAllText($Path, ($Value | ConvertTo-Json -Depth 8), $encoding)
}

Write-JsonFile (Join-Path $manifestFolder 'marketplace.json') @{
    name = 'local-team-chat'
    plugins = @(@{
        name = 'codex-team-chat'
        source = @{ source = 'local'; path = './plugins/codex-team-chat' }
        policy = @{ installation = 'AVAILABLE' }
    })
}
Write-JsonFile (Join-Path $pluginManifest 'plugin.json') @{
    name = 'codex-team-chat'
    version = '0.1.0'
    description = 'Open the Team Chat page in Codex.'
    mcpServers = './.mcp.json'
}
Write-JsonFile (Join-Path $pluginFolder '.mcp.json') @{ mcpServers = @{ codex_team_chat = @{ url = $endpoint } } }

codex plugin marketplace add $market
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
codex plugin add codex-team-chat@local-team-chat
exit $LASTEXITCODE
