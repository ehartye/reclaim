import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function safeReason(value, fallback = "Volume measurement unavailable.") {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  if (!cleaned) return fallback;
  return cleaned.length > 200 ? cleaned.slice(0, 197) + "..." : cleaned;
}

export function extractDriveLetter(driveRoot) {
  if (typeof driveRoot !== "string") return null;
  const match = driveRoot.trim().match(/^([a-z]):[\\/]$/i);
  return match ? match[1].toUpperCase() : null;
}

function normalizeVolumeResult(raw, driveRoot) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      available: false,
      driveRoot,
      reason: "Volume lookup returned invalid data.",
    };
  }
  if (raw.available === false) {
    return {
      available: false,
      driveRoot: typeof raw.driveRoot === "string" ? raw.driveRoot : driveRoot,
      reason: safeReason(raw.reason),
    };
  }
  if (raw.available === true) {
    const totalBytes = raw.totalBytes;
    const freeBytes = raw.freeBytes;
    const usedBytes =
      raw.usedBytes !== undefined ? raw.usedBytes : totalBytes - freeBytes;
    if (
      !Number.isSafeInteger(totalBytes) ||
      totalBytes < 0 ||
      !Number.isSafeInteger(freeBytes) ||
      freeBytes < 0 ||
      freeBytes > totalBytes ||
      !Number.isSafeInteger(usedBytes) ||
      usedBytes < 0
    ) {
      return {
        available: false,
        driveRoot,
        reason: "Volume size metrics failed validation.",
      };
    }
    return {
      available: true,
      driveRoot: typeof raw.driveRoot === "string" ? raw.driveRoot : driveRoot,
      source: raw.source === "saved-scan-disk" ? "saved-scan-disk" : "get-volume",
      measuredAt:
        typeof raw.measuredAt === "string" && raw.measuredAt
          ? raw.measuredAt
          : new Date().toISOString(),
      totalBytes,
      freeBytes,
      usedBytes,
    };
  }
  if (raw.Size !== undefined || raw.SizeRemaining !== undefined) {
    const size = raw.Size;
    const remaining = raw.SizeRemaining;
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      !Number.isSafeInteger(remaining) ||
      remaining < 0 ||
      remaining > size
    ) {
      return {
        available: false,
        driveRoot,
        reason: "Get-Volume returned invalid capacity values.",
      };
    }
    return {
      available: true,
      driveRoot,
      source: "get-volume",
      measuredAt: new Date().toISOString(),
      totalBytes: size,
      freeBytes: remaining,
      usedBytes: size - remaining,
    };
  }
  return {
    available: false,
    driveRoot,
    reason: "Volume lookup returned an unrecognized payload.",
  };
}

export async function lookupVolume(driveRoot, { volumeLookup } = {}) {
  if (typeof volumeLookup === "function") {
    try {
      const injected = await volumeLookup(driveRoot);
      return normalizeVolumeResult(injected, driveRoot);
    } catch (error) {
      return {
        available: false,
        driveRoot,
        reason: safeReason(error?.message, "Volume lookup failed."),
      };
    }
  }

  if (process.platform !== "win32") {
    return {
      available: false,
      driveRoot,
      reason: "Live volume measurement via Get-Volume is only supported on Windows.",
    };
  }

  const letter = extractDriveLetter(driveRoot);
  if (!letter || !/^[A-Z]$/.test(letter)) {
    return {
      available: false,
      driveRoot,
      reason: "Get-Volume requires a local drive letter root.",
    };
  }

  const normalizedRoot = `${letter}:\\`;
  const command = `Get-Volume -DriveLetter '${letter}' | Select-Object DriveLetter, Size, SizeRemaining | ConvertTo-Json -Compress`;

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
      {
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 64 * 1024,
      },
    );
    const trimmed = String(stdout || "").trim();
    if (!trimmed) {
      return {
        available: false,
        driveRoot: normalizedRoot,
        reason: "Get-Volume returned no output.",
      };
    }
    const parsed = JSON.parse(trimmed);
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    return normalizeVolumeResult(entry, normalizedRoot);
  } catch (error) {
    return {
      available: false,
      driveRoot: normalizedRoot,
      reason: safeReason(
        error?.killed
          ? "Get-Volume timed out after 15 seconds."
          : error?.message,
        "Get-Volume could not measure the drive.",
      ),
    };
  }
}
