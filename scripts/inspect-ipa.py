"""Read Expo baseline data from the published IPA without extracting it."""

import datetime
import hashlib
import json
import plistlib
import re
import sys
import uuid
from pathlib import Path
from zipfile import ZipFile


def require(condition, message):
    if not condition:
        raise ValueError(message)


def inspect(path):
    with path.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    with ZipFile(path) as archive:
        matches = [name for name in archive.namelist() if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", name)]
        require(len(matches) == 1, "IPA must contain exactly one main app")
        root = matches[0].removesuffix("Info.plist")
        info = plistlib.loads(archive.read(root + "Info.plist"))
        expo = plistlib.loads(archive.read(root + "Expo.plist"))
        require(info["CFBundleIdentifier"] == "com.zh0ngtian.u4", "IPA is not U4")
        require(info.get("T3CustomAppUpdatesEnabled") is True and expo.get("EXUpdatesEnabled") is True,
                "IPA does not support the custom Expo update source")
        version = expo["EXUpdatesRuntimeVersion"]
        if version == "file:fingerprint":
            version = archive.read(root + "EXUpdates.bundle/fingerprint").decode("ascii").strip()
        require(isinstance(version, str) and re.fullmatch(r"[0-9a-f]{40,64}", version),
                "IPA does not contain a valid Expo fingerprint")
        embedded = json.loads(archive.read(root + "EXUpdates.bundle/app.manifest"))
        created = embedded["commitTime"]
        require(type(created) is int and created > 0, "Invalid embedded update timestamp")
        build = info["CFBundleVersion"]
        require(isinstance(build, str) and build.isdecimal() and int(build) > 0, "Invalid IPA build number")
        for name in archive.namelist():
            if name.startswith(root + "PlugIns/") and name.endswith(".appex/Info.plist"):
                extension = plistlib.loads(archive.read(name))
                require(extension["CFBundleVersion"] == build, f"Build number mismatch in {name}")
        return {
            "appVersion": info["CFBundleShortVersionString"],
            "buildNumber": build,
            "bundleIdentifier": info["CFBundleIdentifier"],
            "minimumIOS": info["MinimumOSVersion"],
            "runtimeVersion": version,
            "embeddedUpdateId": str(uuid.UUID(embedded["id"])),
            "embeddedCreatedAt": datetime.datetime.fromtimestamp(
                created / 1000, datetime.timezone.utc
            ).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "embeddedLaunchSha256": hashlib.sha256(archive.read(root + "main.jsbundle")).hexdigest(),
            "ipaSha256": digest,
            "ipaBytes": path.stat().st_size,
            "xcodeBuild": info["DTXcodeBuild"],
            "sdk": info["DTSDKName"],
        }


if __name__ == "__main__":
    print(json.dumps(inspect(Path(sys.argv[1]))))
