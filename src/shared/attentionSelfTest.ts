/**
 * Fixed Python self-test for the optional attention accelerators (0.2.6+).
 *
 * The renderer never supplies code or arguments to this script: it is a
 * constant, and the main process only chooses the instance's interpreter. The
 * test goes beyond `import sageattention`: it verifies the package version and
 * runs a tiny CUDA attention kernel, so a wheel that imports but crashes on
 * this GPU is reported as failed instead of silently enabled. 0.2.7 adds Comfy
 * Kitchen (INT8 attention) and distinguishes "not installed" from "installed
 * but import failed".
 */
import type { AttentionSelfTestPackage, AttentionSelfTestResult } from './types'

export const ATTENTION_SELF_TEST_SCRIPT = `
import importlib, importlib.metadata, json, sys

def package_info(dist_name, import_name=None):
    import_name = import_name or dist_name
    version = ""
    has_dist = False
    try:
        version = importlib.metadata.version(dist_name)
        has_dist = True
    except Exception:
        pass
    try:
        importlib.import_module(import_name)
        return {"installed": True, "version": version, "ok": True, "error": ""}
    except Exception as e:
        return {
            "installed": has_dist,
            "version": version,
            "ok": False,
            "error": type(e).__name__ + ": " + str(e),
        }

out = {
    "ok": True,
    "pythonVersion": sys.version.split()[0],
    "cudaAvailable": False,
    "sageattention": package_info("sageattention"),
    "xformers": package_info("xformers"),
    "comfyKitchen": package_info("comfy-kitchen", "comfy_kitchen"),
}

try:
    import torch
    out["torchVersion"] = str(torch.__version__)
    out["cudaVersion"] = str(torch.version.cuda or "")
    out["cudaAvailable"] = bool(torch.cuda.is_available())
    if out["cudaAvailable"]:
        out["gpuName"] = torch.cuda.get_device_name(0)
        major, minor = torch.cuda.get_device_capability(0)
        out["computeCapability"] = str(major) + "." + str(minor)
except Exception as e:
    out["ok"] = False
    out["error"] = "torch: " + type(e).__name__ + ": " + str(e)

if out.get("cudaAvailable"):
    try:
        q = torch.randn(1, 64, 4, 64, device="cuda", dtype=torch.float16)
        k = torch.randn_like(q)
        v = torch.randn_like(q)
        if out["sageattention"]["installed"]:
            try:
                from sageattention import sageattn
                o = sageattn(q, k, v, tensor_layout="NHD", is_causal=False)
                torch.cuda.synchronize()
                out["sageattention"]["ok"] = bool(torch.isfinite(o).all())
                if not out["sageattention"]["ok"]:
                    out["sageattention"]["error"] = "non-finite output"
            except Exception as e:
                out["sageattention"]["ok"] = False
                out["sageattention"]["error"] = "kernel: " + type(e).__name__ + ": " + str(e)
        if out["xformers"]["installed"]:
            try:
                from xformers.ops import memory_efficient_attention
                o = memory_efficient_attention(q, k, v)
                torch.cuda.synchronize()
                out["xformers"]["ok"] = bool(torch.isfinite(o).all())
                if not out["xformers"]["ok"]:
                    out["xformers"]["error"] = "non-finite output"
            except Exception as e:
                out["xformers"]["ok"] = False
                out["xformers"]["error"] = "kernel: " + type(e).__name__ + ": " + str(e)
        if out["comfyKitchen"]["installed"]:
            try:
                import comfy_kitchen as ck
                if not hasattr(ck, "int8_attention") or not hasattr(ck, "int8_attention_is_available"):
                    raise RuntimeError("comfy_kitchen has no int8 attention API")
                if not ck.int8_attention_is_available():
                    raise RuntimeError("INT8 attention kernel is unavailable on this device")
                qc = q.permute(0, 2, 1, 3).contiguous()
                kc = k.permute(0, 2, 1, 3).contiguous()
                vc = v.permute(0, 2, 1, 3).contiguous()
                o = ck.int8_attention(qc, kc, vc)
                torch.cuda.synchronize()
                out["comfyKitchen"]["ok"] = bool(torch.isfinite(o).all())
                if not out["comfyKitchen"]["ok"]:
                    out["comfyKitchen"]["error"] = "non-finite output"
            except Exception as e:
                out["comfyKitchen"]["ok"] = False
                out["comfyKitchen"]["error"] = "kernel: " + type(e).__name__ + ": " + str(e)
    except Exception as e:
        out["ok"] = False
        out["error"] = "kernel setup: " + type(e).__name__ + ": " + str(e)
else:
    for key in ("sageattention", "xformers", "comfyKitchen"):
        if out[key]["installed"]:
            out[key]["ok"] = False
            out[key]["error"] = "CUDA unavailable; kernel not tested"

for key in ("sageattention", "xformers", "comfyKitchen"):
    if out[key]["installed"] and not out[key]["ok"]:
        out["ok"] = False

print(json.dumps(out))
`

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function packageResult(value: unknown): AttentionSelfTestPackage {
  const raw = asRecord(value)
  return {
    installed: Boolean(raw.installed),
    version: text(raw.version),
    ok: Boolean(raw.ok),
    error: text(raw.error)
  }
}

export function emptyAttentionSelfTest(
  error: string,
  testedAt = Date.now()
): AttentionSelfTestResult {
  return {
    ok: false,
    testedAt,
    cudaAvailable: false,
    sageattention: { installed: false, ok: false, error },
    xformers: { installed: false, ok: false, error },
    comfyKitchen: { installed: false, ok: false, error },
    error
  }
}

/** Parse the last JSON line printed by the self-test script. */
export function parseAttentionSelfTest(
  stdout: string,
  testedAt = Date.now(),
  fallbackError?: string
): AttentionSelfTestResult {
  const line = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .pop()
  let parsed: unknown
  try {
    parsed = line ? JSON.parse(line) : null
  } catch {
    return emptyAttentionSelfTest(fallbackError || 'Invalid self-test JSON', testedAt)
  }
  if (!parsed || typeof parsed !== 'object') {
    return emptyAttentionSelfTest(fallbackError || 'Empty self-test output', testedAt)
  }
  const raw = asRecord(parsed)
  return {
    ok: Boolean(raw.ok),
    testedAt,
    pythonVersion: text(raw.pythonVersion),
    torchVersion: text(raw.torchVersion),
    cudaVersion: text(raw.cudaVersion),
    gpuName: text(raw.gpuName),
    computeCapability: text(raw.computeCapability),
    cudaAvailable: Boolean(raw.cudaAvailable),
    sageattention: packageResult(raw.sageattention),
    xformers: packageResult(raw.xformers),
    comfyKitchen: packageResult(raw.comfyKitchen),
    error: text(raw.error) || fallbackError
  }
}
