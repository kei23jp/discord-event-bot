param([string]$Node="node", [string]$Wrangler="")
$ErrorActionPreference="Stop"
Set-Location $PSScriptRoot
"starting" | Set-Content -Encoding ascii dialog.local.txt
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$config=Get-Content -Raw -Encoding UTF8 wrangler.pilot.json | ConvertFrom-Json
$form = New-Object Windows.Forms.Form
$form.Text="Discord Bot / Cloudflare Workers"
$form.ClientSize=New-Object Drawing.Size(535,205)
$form.StartPosition="CenterScreen"
$form.Add_Shown({"shown" | Set-Content -Encoding ascii dialog.local.txt; $form.Activate();$box.Focus() | Out-Null})
$form.FormBorderStyle="FixedDialog"
$form.MaximizeBox=$false
$form.Font=New-Object Drawing.Font("Segoe UI",10)
$label=New-Object Windows.Forms.Label
$label.SetBounds(18,15,500,95)
$label.Text="Discord Bot token for App $($config.vars.APP_ID)"+[Environment]::NewLine+"Server ID  $($config.vars.GUILDS)"+[Environment]::NewLine+"Save as a Cloudflare secret on $($config.name) and connect the Discord application. No token file is created."
$box=New-Object Windows.Forms.TextBox
$box.SetBounds(18,110,497,26)
$box.UseSystemPasswordChar=$true
$box.MaxLength=240
$go=New-Object Windows.Forms.Button
$go.SetBounds(315,153,200,34)
$go.Text="Save and connect"
$go.DialogResult=[Windows.Forms.DialogResult]::OK
$form.Controls.AddRange(@($label,$box,$go))
$form.AcceptButton=$go
"opening" | Set-Content -Encoding ascii dialog.local.txt
if ($form.ShowDialog() -eq 'OK' -and $box.Text.Length -gt 30) {
  "submitted" | Set-Content -Encoding ascii dialog.local.txt
  $form.Hide()
  $env:WRANGLER_SEND_METRICS="false"
  $env:CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV="false"
  $box.Text.Trim() | & $Node connect.mjs $Wrangler
}
$box.Clear()
$form.Dispose()
"closed" | Set-Content -Encoding ascii dialog.local.txt
