<#
.SYNOPSIS
Installs the latest Clopsie signed developer preview APK on a connected Android device.

.DESCRIPTION
Developer preview installer for Clopsie (https://github.com/Abu103/clopsie).

Downloads the latest clopsie-v* GitHub Release APK and its .sha256 checksum,
verifies the SHA-256 of the APK (fail closed), checks that adb is available
and an Android device is connected, then runs "adb install -r".

New releases are signed with the Clopsie release key. clopsie-v0.1.0-dev.2 and
earlier previews were debug-signed, so the first release-signed install over
dev.2 fails with a signature mismatch. Uninstall org.clopsie.app once before
that first install (this deletes app data: settings, stored API keys, Link
pairings, library index), then rerun this script.

This is a developer preview, not a production app: it is not on the
Play Store, it does not auto-update, and reinstalling can lose app data. Use a
test device. The script sends no telemetry and needs no secrets or GitHub
token. It uses only built-in PowerShell so it works from a clone and as a
remote one-liner:

  powershell -ExecutionPolicy Bypass -File scripts/setup-dev.ps1

  irm https://raw.githubusercontent.com/Abu103/clopsie/main/scripts/setup-dev.ps1 | iex

.PARAMETER Version
Release tag to install, for example clopsie-v0.1.0-dev.1, v0.1.0-dev.1, or
0.1.0-dev.1. Defaults to the latest published clopsie-v* release.

.PARAMETER ApkPath
Install a local APK instead of downloading a release. The matching checksum
file <ApkPath>.sha256 must sit next to the APK.

.PARAMETER Serial
Target device serial as shown by "adb devices". Required when more than one
device is connected.

.PARAMETER DryRun
Show the release, checksum source, adb command, and device that would be used
without downloading or installing anything.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts/setup-dev.ps1 -DryRun

.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts/setup-dev.ps1 -Version 0.1.0-dev.1 -Serial R58M1234567
#>
param(
    [string]$Version = "",
    [string]$ApkPath = "",
    [string]$Serial = "",
    [switch]$DryRun
)

& {
    param(
        [string]$Version = "",
        [string]$ApkPath = "",
        [string]$Serial = "",
        [switch]$DryRun
    )

    Set-StrictMode -Version Latest
    $ErrorActionPreference = "Stop"
    $ProgressPreference = "SilentlyContinue"

    $repo = "Abu103/clopsie"
    $apiBase = "https://api.github.com/repos/$repo"
    $userAgent = "clopsie-setup-dev"

    function Write-Step([string]$Message) {
        Write-Host "[clopsie] $Message"
    }

    function Get-ReleaseTag([string]$InputVersion) {
        $raw = $InputVersion.Trim()
        if ($raw -match '(?i)^clopsie-') { $raw = $raw.Substring("clopsie-".Length) }
        if ($raw -match '(?i)^v') { $raw = $raw.Substring(1) }
        if (-not $raw) {
            throw "Invalid -Version value. Use a release tag such as clopsie-v0.1.0-dev.1."
        }
        if ($raw -notmatch '^[0-9A-Za-z._-]+$') {
            throw "Invalid -Version value '$InputVersion'. Only letters, digits, dots, hyphens, and underscores are allowed."
        }
        return "clopsie-v$raw"
    }

    function Get-Release([string]$Tag) {
        $headers = @{
            "Accept" = "application/vnd.github+json"
            "X-GitHub-Api-Version" = "2022-11-28"
        }
        if ($Tag) {
            $encoded = [Uri]::EscapeDataString($Tag)
            try {
                $tagRelease = Invoke-RestMethod -Uri "$apiBase/releases/tags/$encoded" -Headers $headers -UserAgent $userAgent -TimeoutSec 30
            } catch {
                throw "Could not find GitHub Release '$Tag' in $repo. Check the tag at https://github.com/$repo/releases. Details: $($_.Exception.Message)"
            }
            if ($null -eq $tagRelease) {
                throw "Could not find GitHub Release '$Tag' in $repo. Check the tag at https://github.com/$repo/releases."
            }
            return $tagRelease
        }
        try {
            $fetched = Invoke-RestMethod -Uri "$apiBase/releases?per_page=100" -Headers $headers -UserAgent $userAgent -TimeoutSec 30
        } catch {
            throw "Could not list releases from GitHub ($repo). Check your network or proxy. Details: $($_.Exception.Message)"
        }
        # Windows PowerShell 5.1 pipes a JSON array from Invoke-RestMethod as one
        # object, so normalize it with foreach instead of wrapping it in @().
        $releases = @()
        foreach ($item in $fetched) { $releases += $item }
        $candidates = @()
        foreach ($item in $releases) {
            if ($item.draft -ne $true -and [string]$item.tag_name -match '^clopsie-v') { $candidates += $item }
        }
        if ($candidates.Count -eq 0) {
            throw "No published clopsie-v* release was found in $repo yet. See https://github.com/$repo/releases, or pass -ApkPath to install a local APK."
        }
        return ($candidates | Sort-Object -Property @{ Expression = { if ($_.published_at) { [string]$_.published_at } else { [string]$_.created_at } } } -Descending | Select-Object -First 1)
    }

    function Get-ReleaseAssets($Release) {
        $tag = [string]$Release.tag_name
        $assets = @($Release.assets)
        $apks = @($assets | Where-Object { $_.name -match '^clopsie-android-[A-Za-z0-9._-]+\.apk$' })
        if ($apks.Count -eq 0) {
            throw "Release $tag has no clopsie-android-*.apk asset. See https://github.com/$repo/releases/tag/$tag."
        }
        if ($apks.Count -gt 1) {
            $names = ($apks | ForEach-Object { $_.name }) -join ", "
            throw "Release $tag has more than one Android APK asset ($names). Refusing to guess which one to install. Use -ApkPath to pick a local APK."
        }
        $apk = $apks[0]
        $sumName = [string]$apk.name + ".sha256"
        $sum = @($assets | Where-Object { $_.name -eq $sumName })
        if ($sum.Count -eq 0) {
            throw "Release $tag is missing the checksum asset $sumName. Refusing to install an APK that cannot be verified."
        }
        foreach ($asset in @($apk, $sum[0])) {
            if ([string]$asset.name -notmatch '^[A-Za-z0-9._-]+$') {
                throw "Release $tag has an unexpected asset name '$($asset.name)'. Refusing to download it."
            }
            if ([string]$asset.browser_download_url -notmatch '^https://github\.com/') {
                throw "Release $tag has an unexpected download URL for $($asset.name). Refusing to download it."
            }
        }
        return @{ Tag = $tag; Apk = $apk; Checksum = $sum[0] }
    }

    function Save-Asset($Asset, [string]$Destination) {
        try {
            Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile $Destination -UseBasicParsing -Headers @{ "Accept" = "application/octet-stream" } -UserAgent $userAgent -TimeoutSec 300
        } catch {
            throw "Download failed for $($Asset.name): $($_.Exception.Message)"
        }
        if (-not (Test-Path -LiteralPath $Destination -PathType Leaf)) {
            throw "Download did not produce $Destination."
        }
        if ((Get-Item -LiteralPath $Destination).Length -le 0) {
            throw "Downloaded file $($Asset.name) is empty."
        }
    }

    function Get-ExpectedSha256([string]$ChecksumFile) {
        if (-not (Test-Path -LiteralPath $ChecksumFile -PathType Leaf)) {
            throw "Checksum file not found next to the APK: $ChecksumFile. Put the matching .sha256 file there, or omit -ApkPath to download and verify the release."
        }
        $content = [string](Get-Content -LiteralPath $ChecksumFile -Raw)
        $found = [regex]::Match($content, '(?m)^\s*([0-9a-fA-F]{64})\b')
        if (-not $found.Success) {
            throw "Checksum file $ChecksumFile is malformed: expected a 64-character SHA-256 hex value."
        }
        return $found.Groups[1].Value.ToLowerInvariant()
    }

    function Get-Sha256Hex([string]$FilePath) {
        # Compute in .NET instead of Get-FileHash, which is not available in
        # every Windows PowerShell 5.1 installation.
        $sha = [System.Security.Cryptography.SHA256]::Create()
        $stream = [System.IO.File]::OpenRead($FilePath)
        try {
            $bytes = $sha.ComputeHash($stream)
            return ([System.BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()
        } finally {
            $stream.Dispose()
            $sha.Dispose()
        }
    }

    function Assert-Sha256([string]$FilePath, [string]$ChecksumFile) {
        $expected = Get-ExpectedSha256 $ChecksumFile
        $actual = Get-Sha256Hex $FilePath
        if ($actual -ne $expected) {
            throw "SHA-256 mismatch for $(Split-Path -Leaf $FilePath): expected $expected, got $actual. Refusing to install."
        }
        return $actual
    }

    function Get-AdbPath {
        $command = Get-Command adb -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -eq $command) {
            throw "adb was not found on PATH. Install Android SDK platform-tools (https://developer.android.com/tools/releases/platform-tools), add its folder to PATH, then reopen the terminal."
        }
        return $command.Source
    }

    function Get-AdbDevices([string]$AdbPath) {
        try {
            $output = @(& $AdbPath devices 2>&1 | ForEach-Object { [string]$_ })
        } catch {
            throw "Could not run adb at $AdbPath. Details: $($_.Exception.Message)"
        }
        $exitCode = $LASTEXITCODE
        if ($exitCode -ne 0) {
            throw "adb devices failed (exit code $exitCode): $(($output | Where-Object { $_ }) -join ' ')"
        }
        $devices = @()
        foreach ($line in $output) {
            $trimmed = $line.Trim()
            if (-not $trimmed) { continue }
            if ($trimmed -match '^(List of devices attached|\*.*)$') { continue }
            $parts = $trimmed -split '\s+'
            if ($parts.Count -lt 2) { continue }
            $devices += [pscustomobject]@{ Serial = $parts[0]; State = $parts[1] }
        }
        return $devices
    }

    function Resolve-TargetDevice([string]$AdbPath, [string]$RequestedSerial) {
        if ($RequestedSerial -and $RequestedSerial -notmatch '^[A-Za-z0-9][A-Za-z0-9._:-]*$') {
            throw "Invalid -Serial value '$RequestedSerial'. Use a serial from 'adb devices' (letters, digits, dots, colons, hyphens, and underscores)."
        }
        $devices = @(Get-AdbDevices $AdbPath)
        $ready = @($devices | Where-Object { $_.State -eq "device" })
        if ($RequestedSerial) {
            $picked = @($devices | Where-Object { $_.Serial -eq $RequestedSerial })
            if ($picked.Count -eq 0) {
                $found = if ($devices.Count -gt 0) { ($devices | ForEach-Object { "$($_.Serial) ($($_.State))" }) -join ", " } else { "none" }
                throw "Device '$RequestedSerial' is not connected according to 'adb devices'. Connected: $found."
            }
            if ($picked[0].State -ne "device") {
                throw "Device '$RequestedSerial' is listed as '$($picked[0].State)', not ready. Unlock the phone, accept the USB debugging prompt, and check 'adb devices'."
            }
            return $RequestedSerial
        }
        if ($ready.Count -eq 1) { return $ready[0].Serial }
        if ($ready.Count -eq 0) {
            $other = @($devices | Where-Object { $_.State -ne "device" })
            if ($other.Count -gt 0) {
                $list = ($other | ForEach-Object { "$($_.Serial) ($($_.State))" }) -join ", "
                throw "No device is ready for install. adb reports: $list. Unlock the phone and accept the USB debugging prompt."
            }
            throw "No Android device found. Connect a phone with USB debugging enabled and try again; 'adb devices' should list it as 'device'."
        }
        $serials = ($ready | ForEach-Object { $_.Serial }) -join ", "
        throw "More than one device is connected ($serials). Rerun with -Serial <serial> to pick one."
    }

    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch {
        # Newer PowerShell (.NET Core) manages TLS itself; nothing to do.
    }

    Write-Host ""
    Write-Host "Clopsie developer preview installer"
    Write-Host "Release-signed test build: not production, not on the Play Store, no auto-update, may lose data. Use a test device."
    Write-Host "Coming from dev.2 or an older debug-signed preview? Uninstall org.clopsie.app once first (deletes app data)."
    if ($DryRun) { Write-Host "Dry run: nothing will be downloaded or installed." }
    Write-Host ""

    if ($ApkPath -and $Version) {
        throw "Use either -ApkPath or -Version, not both."
    }
    if ($Serial -and $Serial -notmatch '^[A-Za-z0-9][A-Za-z0-9._:-]*$') {
        throw "Invalid -Serial value '$Serial'. Use a serial from 'adb devices' (letters, digits, dots, colons, hyphens, and underscores)."
    }

    $downloadDir = $null
    try {
        # 1. Resolve the APK source.
        $apkFull = $null
        $checksumFile = $null
        $sourceLabel = $null

        if ($ApkPath) {
            Write-Step "1/5 Using local APK: $ApkPath"
            if (-not (Test-Path -LiteralPath $ApkPath -PathType Leaf)) {
                throw "APK not found: $ApkPath"
            }
            $apkFull = (Resolve-Path -LiteralPath $ApkPath).ProviderPath
            $checksumFile = "$apkFull.sha256"
            if (-not (Test-Path -LiteralPath $checksumFile -PathType Leaf)) {
                throw "Checksum file not found next to the APK: $checksumFile. Put the matching .sha256 file there, or omit -ApkPath to download and verify the release."
            }
            $sourceLabel = Split-Path -Leaf $apkFull
        } else {
            $tag = ""
            if ($Version) { $tag = Get-ReleaseTag $Version }
            if ($tag) {
                Write-Step "1/5 Looking up GitHub Release $tag..."
            } else {
                Write-Step "1/5 Looking up the latest clopsie-v* GitHub Release..."
            }
            $release = Get-Release $tag
            $assets = Get-ReleaseAssets $release
            $apkAsset = $assets.Apk
            $sumAsset = $assets.Checksum
            Write-Host "      release: $($assets.Tag)"
            Write-Host "      asset:   $($apkAsset.name)"
            $sourceLabel = [string]$apkAsset.name
            if ($DryRun) {
                Write-Step "2/5 Skipping download in dry run"
                Write-Host "      apk:      $($apkAsset.browser_download_url)"
                Write-Host "      checksum: $($sumAsset.browser_download_url)"
                $apkFull = $sourceLabel
                $checksumFile = $null
            } else {
                $downloadDir = Join-Path ([System.IO.Path]::GetTempPath()) ("clopsie-setup-" + [Guid]::NewGuid().ToString("N"))
                New-Item -ItemType Directory -Path $downloadDir -Force | Out-Null
                $apkFull = Join-Path $downloadDir $sourceLabel
                $checksumFile = "$apkFull.sha256"
                Write-Step "2/5 Downloading APK and checksum..."
                Save-Asset $apkAsset $apkFull
                Save-Asset $sumAsset $checksumFile
            }
        }

        # 2. Verify SHA-256 (fail closed).
        if ($DryRun -and -not $checksumFile) {
            Write-Step "3/5 Checksum is verified after download (skipped in dry run)"
        } else {
            Write-Step "3/5 Verifying SHA-256..."
            $verifiedHash = Assert-Sha256 $apkFull $checksumFile
            Write-Host "      ok: $verifiedHash"
        }

        # 3. Check adb and the target device.
        Write-Step "4/5 Checking adb and devices..."
        $adbPath = $null
        $targetSerial = $null
        if ($DryRun) {
            try {
                $adbPath = Get-AdbPath
            } catch {
                Write-Host "      warning: $($_.Exception.Message)"
            }
            if ($adbPath) {
                try {
                    $targetSerial = Resolve-TargetDevice $adbPath $Serial
                    Write-Host "      adb:    $adbPath"
                    Write-Host "      device: $targetSerial"
                } catch {
                    Write-Host "      warning: $($_.Exception.Message)"
                }
            }
        } else {
            $adbPath = Get-AdbPath
            $targetSerial = Resolve-TargetDevice $adbPath $Serial
            Write-Host "      adb:    $adbPath"
            Write-Host "      device: $targetSerial"
        }

        # 4. Install (or print the plan in dry run).
        if ($DryRun) {
            $serialText = if ($targetSerial) { $targetSerial } else { "<serial>" }
            $adbText = if ($adbPath) { $adbPath } else { "adb" }
            Write-Step "5/5 Dry run, would run:"
            Write-Host "      & `"$adbText`" -s $serialText install -r `"$apkFull`""
            Write-Host ""
            Write-Host "Dry run complete. Nothing was downloaded or installed."
            return
        }

        Write-Step "5/5 Installing $sourceLabel on $targetSerial..."
        $installOutput = @(& $adbPath -s $targetSerial install -r $apkFull 2>&1 | ForEach-Object { [string]$_ })
        $installExit = $LASTEXITCODE
        $installText = ($installOutput | Where-Object { $_ }) -join "`n"
        if ($installExit -ne 0 -or $installText -notmatch '(?i)\bSuccess\b') {
            if ($installText -match '(?i)INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match|signature.*mismatch') {
                throw "Install failed because the installed Clopsie build has a different signing key. clopsie-v0.1.0-dev.2 and older previews were debug-signed; the first release-signed install needs a one-time uninstall (this deletes app data): `"$adbPath`" -s $targetSerial uninstall org.clopsie.app then rerun this script. adb said: $($installText.Trim())"
            }
            if ($installText -match '(?i)INSTALL_FAILED_USER_RESTRICTED|user restricted') {
                throw "Install failed because the phone blocked USB installs. Enable 'Install via USB' in Developer options and try again. adb said: $($installText.Trim())"
            }
            throw "adb install failed (exit code $installExit): $($installText.Trim())"
        }
        Write-Host ""
        Write-Host "Installed $sourceLabel on $targetSerial."
        Write-Host "Open Clopsie from the app drawer. This is a release-signed developer preview; re-run this script to update."
    } finally {
        if ($downloadDir -and (Test-Path -LiteralPath $downloadDir)) {
            try {
                Remove-Item -LiteralPath $downloadDir -Recurse -Force -ErrorAction Stop
            } catch {
                # Temp cleanup is best effort; a locked temp file must not fail a successful install.
            }
        }
    }
} -Version $Version -ApkPath $ApkPath -Serial $Serial -DryRun:$DryRun
