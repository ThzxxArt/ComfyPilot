import { describe, expect, it } from 'vitest'
import { parseStartupIssues } from '../../src/main/services/startupIssues'

describe('parseStartupIssues (0.2.0 boot session)', () => {
  it('attributes failures for pack names containing spaces', () => {
    const result = parseStartupIssues('i1', [
      'Traceback (most recent call last):',
      '  File "D:/ComfyUI/custom_nodes/My Pack/__init__.py", line 1, in <module>',
      "ModuleNotFoundError: No module named 'requests'"
    ])
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0].pack).toBe('My Pack')
    expect(result.issues[0].missingModules).toEqual(['requests'])
  })

  it('ignores bare optional-module probes without a failure anchor', () => {
    const result = parseStartupIssues('i1', [
      "[INFO] torch_npu not available: No module named 'torch_npu'",
      '[INFO] No OpenGL_accelerate module loaded'
    ])
    expect(result.issues).toEqual([])
    expect(result.hasIssues).toBe(false)
  })

  it('drops a pack whose only missing import is optional', () => {
    const result = parseStartupIssues('i1', [
      'Traceback (most recent call last):',
      '  File "C:/ComfyUI/custom_nodes/Foo/__init__.py", line 1, in <module>',
      "ModuleNotFoundError: No module named 'torch_npu'"
    ])
    expect(result.issues).toEqual([])
    expect(result.hasIssues).toBe(false)
  })

  it('recognises PRESTARTUP FAILED and resets attribution at a new section', () => {
    const result = parseStartupIssues('i1', [
      'Prestartup times for custom nodes:',
      '  0.1 seconds (PRESTARTUP FAILED): C:/ComfyUI/custom_nodes/Pre',
      'Import times for custom nodes:',
      '  0.2 seconds: C:/ComfyUI/custom_nodes/Ok'
    ])
    expect(result.issues.map((i) => i.pack)).toEqual(['Pre'])
  })

  it('parses 0.50-style prefixed/ANSI logs, keeps scanning past failures and keeps missing modules from Cannot import', () => {
    const lines = [
      '\u001b[92m[INFO]\u001b[0m Import times for custom nodes:',
      '\u001b[92m[INFO]\u001b[0m    0.3 seconds: C:\\Users\\Me\\ComfyUI\\custom_nodes\\My Pack',
      '\u001b[91m[INFO]\u001b[0m    9.1 seconds (IMPORT FAILED): C:\\Users\\Me\\ComfyUI\\custom_nodes\\Broken Pack',
      '\u001b[92m[INFO]\u001b[0m    0.4 seconds: C:\\Users\\Me\\ComfyUI\\custom_nodes\\Later Loaded',
      '[INFO] Cannot import C:\\Users\\Me\\ComfyUI\\custom_nodes\\Broken Pack module for custom nodes: No module named "cv2"',
      '\u001b[91m[ERROR]\u001b[0m 3.2 seconds (IMPORT FAILED): D:\\AI Stuff\\ComfyUI\\custom_nodes\\Second Broken',
      "[INFO] Cannot import D:\\AI Stuff\\ComfyUI\\custom_nodes\\Second Broken module for custom nodes: No module named 'requests'",
      '[INFO] Trying to load custom node C:\\Users\\Me\\ComfyUI\\custom_nodes\\Later Loaded',
      '[INFO] Traceback (most recent call last):',
      '[INFO]   File "C:\\Users\\Me\\ComfyUI\\custom_nodes\\Later Loaded\\nodes.py", line 1',
      "[INFO] ModuleNotFoundError: No module named 'onnx'"
    ]
    const result = parseStartupIssues('i1', lines)
    expect(result.hasIssues).toBe(true)
    expect(result.issues.map((i) => i.pack).sort()).toEqual(['Broken Pack', 'Second Broken'])
    const broken = result.issues.find((i) => i.pack === 'Broken Pack')!
    expect(broken.missingModules).toEqual(['cv2'])
    expect(broken.summary).toContain('cv2')
    const second = result.issues.find((i) => i.pack === 'Second Broken')!
    expect(second.missingModules).toEqual(['requests'])
    // Later Loaded was listed after the failed row; the cross-check still sees
    // it as loaded and drops its optional node warning.
    expect(result.issues.some((i) => i.pack === 'Later Loaded')).toBe(false)
  })

  it('does not swallow a failed pack missing module because of an Error loading hint', () => {
    const result = parseStartupIssues('i1', [
      '[INFO] Trying to load custom node C:\\ComfyUI\\custom_nodes\\BrokenPack',
      '[INFO] Traceback (most recent call last):',
      '[INFO]   File "C:\\ComfyUI\\custom_nodes\\BrokenPack\\__init__.py", line 1',
      "[ERROR] Error loading SomeNode: No module named 'requests'",
      '[INFO] 0.4 seconds (IMPORT FAILED): C:\\ComfyUI\\custom_nodes\\BrokenPack'
    ])
    expect(result.hasIssues).toBe(true)
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0].pack).toBe('BrokenPack')
    expect(result.issues[0].missingModules).toEqual(['requests'])
    expect(result.issues[0].optionalModules || []).toEqual([])
  })

  it('still ignores explicit optional-node hints for a loaded pack', () => {
    const result = parseStartupIssues('i1', [
      '[INFO] Import times for custom nodes:',
      '[INFO]    0.2 seconds: C:\\ComfyUI\\custom_nodes\\Healthy',
      "[WARNING] Healthy: SomeNode could not be imported. No module named 'triton'"
    ])
    expect(result.hasIssues).toBe(false)
    expect(result.issues).toEqual([])
  })

  it('handles [INFO]-prefixed prestartup sections with spaces in paths', () => {
    const result = parseStartupIssues('i1', [
      '[INFO] Prestartup times for custom nodes:',
      '[ERROR]    0.1 seconds (PRESTARTUP FAILED): C:\\My Comfy\\custom_nodes\\Pre Bad',
      '[INFO] Import times for custom nodes:',
      '[INFO]    0.2 seconds: C:\\My Comfy\\custom_nodes\\Good'
    ])
    expect(result.issues.map((i) => i.pack)).toEqual(['Pre Bad'])
  })

  it('ignores non-pack import-time rows and duplicates missing modules', () => {
    const result = parseStartupIssues('i1', [
      '[INFO] Import times for custom nodes:',
      '[INFO]    0.1 seconds: C:\\ComfyUI\\core\\something.py',
      "[INFO] Cannot import C:\\ComfyUI\\custom_nodes\\ShortPack module: No module named 'abc'",
      "[INFO] Cannot import C:\\ComfyUI\\custom_nodes\\Plain Pack module for custom nodes: No module named 'def'",
      "[INFO] Cannot import C:\\ComfyUI\\custom_nodes\\Plain Pack module for custom nodes: No module named 'def'"
    ])
    const plain = result.issues.find((i) => i.pack === 'Plain Pack')!
    expect(plain.summary).toBe("No module named 'def'")
    expect(plain.missingModules).toEqual(['def'])
    expect(result.issues.some((i) => i.pack === 'ShortPack')).toBe(true)
  })

  it('classifies optional modules in Cannot import lines and drops optional-only issues', () => {
    const result = parseStartupIssues('i1', [
      "[INFO] Cannot import C:\\ComfyUI\\custom_nodes\\OptPack module for custom nodes: No module named 'torch_npu'"
    ])
    // Optional-only packs are filtered out, but the optional classification path ran.
    expect(result.hasIssues).toBe(false)
    expect(result.issues).toEqual([])
  })

  it('handles loaded-pack missing modules with Missing dependency and custom summaries', () => {
    const md = parseStartupIssues('i1', [
      '[INFO] Import times for custom nodes:',
      '[INFO]    0.1 seconds: C:\\ComfyUI\\custom_nodes\\LoadedOne',
      '[INFO] Trying to load custom node C:\\ComfyUI\\custom_nodes\\LoadedOne',
      '[INFO] Traceback (most recent call last):',
      '[INFO]   File "C:\\ComfyUI\\custom_nodes\\LoadedOne\\__init__.py", line 1',
      "[INFO] ModuleNotFoundError: No module named 'softdep'"
    ])
    expect(md.hasIssues).toBe(false)
    expect(md.issues).toEqual([])

    const custom = parseStartupIssues('i1', [
      '[INFO] Import times for custom nodes:',
      '[INFO]    0.1 seconds: C:\\ComfyUI\\custom_nodes\\LoadedTwo',
      '[INFO] Trying to load custom node C:\\ComfyUI\\custom_nodes\\LoadedTwo',
      '[INFO] Traceback (most recent call last):',
      '[INFO]   File "C:\\ComfyUI\\custom_nodes\\LoadedTwo\\__init__.py", line 1',
      "[INFO] ModuleNotFoundError: No module named 'softdep'",
      '[INFO] Cannot import C:\\ComfyUI\\custom_nodes\\LoadedTwo module for custom nodes: boom'
    ])
    expect(custom.issues.some((i) => i.pack === 'LoadedTwo')).toBe(false)
  })
})
