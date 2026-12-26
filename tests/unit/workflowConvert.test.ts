import { describe, it, expect } from 'vitest'
import {
  isApiPrompt,
  isUiWorkflow,
  uiWorkflowToApiPrompt,
  toApiPrompt,
  applySeedToPrompt,
  applySeedForIteration
} from '../../src/main/services/workflowConvert'

describe('format detection', () => {
  it('detects API prompt', () => {
    expect(
      isApiPrompt({
        '3': { class_type: 'KSampler', inputs: { seed: 1 } }
      })
    ).toBe(true)
    expect(isApiPrompt({ nodes: [] })).toBe(false)
  })

  it('detects UI workflow', () => {
    expect(isUiWorkflow({ nodes: [{ id: 1, type: 'KSampler' }] })).toBe(true)
    expect(isUiWorkflow({ foo: 1 })).toBe(false)
  })

  it('rejects non-objects and malformed API entries', () => {
    expect(isApiPrompt(null)).toBe(false)
    expect(isApiPrompt(undefined)).toBe(false)
    expect(isApiPrompt('x')).toBe(false)
    expect(isApiPrompt(123)).toBe(false)
    expect(isApiPrompt({})).toBe(false)
    expect(isApiPrompt({ a: { class_type: 'X' } })).toBe(false)
    expect(isApiPrompt({ a: { inputs: {} } })).toBe(false)
    expect(isApiPrompt({ a: { class_type: 'X', inputs: null } })).toBe(false)
    expect(isUiWorkflow(null)).toBe(false)
    expect(isUiWorkflow(undefined)).toBe(false)
    expect(isUiWorkflow('nodes')).toBe(false)
    expect(isUiWorkflow(5)).toBe(false)
    expect(isUiWorkflow({ nodes: {} })).toBe(false)
  })
})

describe('uiWorkflowToApiPrompt', () => {
  const kSampler = {
    id: 3,
    type: 'KSampler',
    inputs: [
      { name: 'model', link: 1 },
      { name: 'positive', link: 2 },
      { name: 'negative', link: 3 },
      { name: 'latent_image', link: 4 }
    ],
    widgets_values: [12345, 'randomize', 20, 8.0, 'euler', 'normal', 1.0]
  }

  const checkpoint = {
    id: 4,
    type: 'CheckpointLoaderSimple',
    inputs: [],
    widgets_values: ['model.safetensors']
  }

  it('maps widgets and skips UI-only names', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [checkpoint, kSampler],
      links: []
    })
    expect(api['3'].class_type).toBe('KSampler')
    expect(api['3'].inputs.seed).toBe(12345)
    expect(api['3'].inputs.steps).toBe(20)
    expect(api['3'].inputs.cfg).toBe(8.0)
    // control_after_generate must not be an API input
    expect(api['3'].inputs).not.toHaveProperty('control_after_generate')
    expect(api['4'].inputs.ckpt_name).toBe('model.safetensors')
  })

  it('filters Note / Reroute / muted nodes', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        { id: 1, type: 'Note', widgets_values: [] },
        { id: 2, type: 'Reroute', inputs: [], outputs: [] },
        {
          id: 3,
          type: 'KSampler',
          mode: 2,
          widgets_values: [1, 'fixed', 10, 7, 'euler', 'normal', 1]
        },
        { id: 4, type: 'CLIPTextEncode', mode: 4, widgets_values: ['hi'] },
        { id: 5, type: 'SaveImage', widgets_values: ['out'] }
      ]
    })
    expect(api['1']).toBeUndefined()
    expect(api['2']).toBeUndefined()
    expect(api['3']).toBeUndefined()
    expect(api['4']).toBeUndefined()
    expect(api['5']).toBeTruthy()
  })

  it('keeps executable LoRA pack types', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [{ id: 1, type: 'Power Lora Loader (rgthree)', widgets_values: [] }]
    })
    expect(api['1']).toBeTruthy()
  })

  it('rewires links through Reroute chain', () => {
    // model source (id 10) → reroute (id 11) → ksample (id 3)
    const nodes = [
      {
        id: 10,
        type: 'CheckpointLoaderSimple',
        inputs: [],
        outputs: [{ name: 'MODEL', links: [100] }],
        widgets_values: ['m.safetensors']
      },
      {
        id: 11,
        type: 'Reroute',
        inputs: [{ name: 'input', link: 100 }],
        outputs: [{ name: 'output', links: [101] }],
        widgets_values: []
      },
      {
        id: 3,
        type: 'KSampler',
        inputs: [
          { name: 'model', link: 101 },
          { name: 'positive', link: null },
          { name: 'negative', link: null },
          { name: 'latent_image', link: null }
        ],
        widgets_values: [1, 'fixed', 10, 7, 'euler', 'normal', 1]
      }
    ]
    const links: Array<[number, number, number, number, number, string]> = [
      [100, 10, 0, 11, 0, 'MODEL'],
      [101, 11, 0, 3, 0, 'MODEL']
    ]
    const api = uiWorkflowToApiPrompt({ nodes, links })
    expect(api['3'].inputs.model).toEqual(['10', 0])
  })

  it('drops dangling links to missing nodes', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 3,
          type: 'KSampler',
          inputs: [{ name: 'model', link: 999 }],
          widgets_values: [1, 'fixed', 10, 7, 'euler', 'normal', 1]
        }
      ],
      links: [[999, 404, 0, 3, 0, 'MODEL']]
    })
    expect(api['3'].inputs.model).toBeUndefined()
    expect(api['3'].inputs.seed).toBe(1)
  })

  it('drops links whose input.link is not in the links table', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 3,
          type: 'KSampler',
          inputs: [{ name: 'model', link: 555 }],
          widgets_values: [1, 'fixed', 10, 7, 'euler', 'normal', 1]
        }
      ],
      links: []
    })
    expect(api['3'].inputs.model).toBeUndefined()
  })

  it('does not treat muted nodes (mode 2) as bypass passthrough', () => {
    const nodes = [
      {
        id: 10,
        type: 'CheckpointLoaderSimple',
        inputs: [],
        outputs: [{ name: 'MODEL', links: [100] }],
        widgets_values: ['m.safetensors']
      },
      {
        id: 3,
        type: 'KSampler',
        mode: 2,
        inputs: [{ name: 'model', link: 100 }],
        outputs: [{ links: [101] }],
        widgets_values: [1, 'fixed', 10, 7, 'euler', 'normal', 1]
      },
      {
        id: 5,
        type: 'VAEDecode',
        inputs: [{ name: 'samples', link: 101 }],
        widgets_values: []
      }
    ]
    const links: Array<[number, number, number, number, number, string]> = [
      [100, 10, 0, 3, 0, 'MODEL'],
      [101, 3, 0, 5, 0, 'MODEL']
    ]
    const api = uiWorkflowToApiPrompt({ nodes, links })
    // muted node is skipped and its output link must NOT reconnect upstream
    expect(api['3']).toBeUndefined()
    expect(api['5'].inputs.samples).toBeUndefined()
  })

  it('rewires through bypassed nodes (mode 4), preferring type-compatible slots', () => {
    const nodes = [
      {
        id: 10,
        type: 'CheckpointLoaderSimple',
        inputs: [],
        outputs: [{ name: 'MODEL', type: 'MODEL', links: [100] }],
        widgets_values: ['m.safetensors']
      },
      {
        id: 12,
        type: 'LoraLoader',
        mode: 4,
        inputs: [
          { name: 'clip', link: null, type: 'CLIP' },
          { name: 'model', link: 100, type: 'MODEL' }
        ],
        outputs: [{ name: 'MODEL', type: 'MODEL', links: [101] }],
        widgets_values: ['l.safetensors', 0.8, 0.8]
      },
      {
        id: 5,
        type: 'KSampler',
        inputs: [{ name: 'model', link: 101, type: 'MODEL' }],
        widgets_values: [1, 'fixed', 10, 7, 'euler', 'normal', 1]
      }
    ]
    const links: Array<[number, number, number, number, number, string]> = [
      [100, 10, 0, 12, 1, 'MODEL'],
      [101, 12, 0, 5, 0, 'MODEL']
    ]
    const api = uiWorkflowToApiPrompt({ nodes, links })
    expect(api['12']).toBeUndefined()
    // output slot 0 (MODEL) is at input slot 1, not slot 0 (CLIP)
    expect(api['5'].inputs.model).toEqual(['10', 0])
  })

  it('does not rewire a bypassed node when no input type matches the output', () => {
    const nodes = [
      {
        id: 10,
        type: 'CLIPTextEncode',
        inputs: [],
        outputs: [{ name: 'CONDITIONING', type: 'CONDITIONING', links: [100] }],
        widgets_values: ['prompt']
      },
      {
        id: 12,
        type: 'MysteryBypass',
        mode: 4,
        inputs: [{ name: 'conditioning', link: 100, type: 'CONDITIONING' }],
        outputs: [{ name: 'MODEL', type: 'MODEL', links: [101] }],
        widgets_values: []
      },
      {
        id: 5,
        type: 'VAEDecode',
        inputs: [{ name: 'samples', link: 101, type: 'LATENT' }],
        widgets_values: []
      }
    ]
    const links: Array<[number, number, number, number, number, string]> = [
      [100, 10, 0, 12, 0, 'CONDITIONING'],
      [101, 12, 0, 5, 0, 'LATENT']
    ]
    const api = uiWorkflowToApiPrompt({ nodes, links })
    expect(api['5'].inputs.samples).toBeUndefined()
  })

  it('falls back to same-index routing for bypassed nodes without type metadata', () => {
    const nodes = [
      {
        id: 10,
        type: 'CheckpointLoaderSimple',
        inputs: [],
        outputs: [{ links: [100] }],
        widgets_values: ['m.safetensors']
      },
      {
        id: 12,
        type: 'LoraLoader',
        mode: 4,
        inputs: [{ name: 'model', link: 100 }],
        outputs: [{ links: [101] }],
        widgets_values: ['l.safetensors', 0.8, 0.8]
      },
      {
        id: 5,
        type: 'VAEDecode',
        inputs: [{ name: 'samples', link: 101 }],
        widgets_values: []
      }
    ]
    const links: Array<[number, number, number, number, number, string]> = [
      [100, 10, 0, 12, 0, 'MODEL'],
      [101, 12, 0, 5, 0, 'MODEL']
    ]
    const api = uiWorkflowToApiPrompt({ nodes, links })
    expect(api['12']).toBeUndefined()
    expect(api['5'].inputs.samples).toEqual(['10', 0])
  })

  it('injects PrimitiveNode values instead of stale target widgets_values', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 10,
          type: 'PrimitiveNode',
          outputs: [{ name: 'STRING', links: [100] }],
          widgets_values: ['fresh prompt']
        },
        {
          id: 3,
          type: 'CLIPTextEncode',
          inputs: [{ name: 'text', link: 100, widget: { name: 'text' }, type: 'STRING' }],
          widgets_values: ['stale prompt']
        }
      ],
      links: [[100, 10, 0, 3, 0, 'STRING']]
    })
    expect(api['10']).toBeUndefined()
    expect(api['3'].inputs.text).toBe('fresh prompt')
  })

  it('injects PrimitiveNode values from object widgets and through Reroute chains', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 10,
          type: 'PrimitiveNode',
          outputs: [{ name: 'INT', links: [100] }],
          widgets_values: { value: 4242 }
        },
        { id: 11, type: 'Reroute', inputs: [{ name: 'input', link: 100 }] },
        {
          id: 3,
          type: 'KSampler',
          inputs: [{ name: 'seed', link: 101, widget: { name: 'seed' }, type: 'INT' }],
          widgets_values: [7, 'randomize', 20, 8, 'euler', 'normal', 1]
        }
      ],
      links: [
        [100, 10, 0, 11, 0, 'INT'],
        [101, 11, 0, 3, 0, 'INT']
      ]
    })
    expect(api['3'].inputs.seed).toBe(4242)
    expect(api['3'].inputs.steps).toBe(20)
    expect(api['3'].inputs.cfg).toBe(8)
  })

  it('maps named object widgets_values entries by input/widget name', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 3,
          type: 'KSampler',
          widgets_values: {
            seed: 123,
            control_after_generate: 'fixed',
            steps: 18,
            cfg: 6.5,
            sampler_name: 'euler',
            scheduler: 'normal',
            denoise: 0.9
          }
        },
        {
          id: 4,
          type: 'CustomNamedNode',
          inputs: [
            { name: 'alpha', widget: { name: 'alpha' } },
            { name: 'beta', widget: { name: 'beta' } }
          ],
          widgets_values: { beta: 'two', alpha: 1, upload: 'ignored.png' }
        }
      ]
    })
    expect(api['3'].inputs.seed).toBe(123)
    expect(api['3'].inputs.steps).toBe(18)
    expect(api['3'].inputs.cfg).toBe(6.5)
    expect(api['3'].inputs).not.toHaveProperty('control_after_generate')
    expect(api['4'].inputs.alpha).toBe(1)
    expect(api['4'].inputs.beta).toBe('two')
    expect(api['4'].inputs).not.toHaveProperty('upload')
  })

  it('rejects empty UI graphs and unsupported subgraph definitions', () => {
    expect(() => toApiPrompt({ nodes: [] })).toThrow(/empty/i)
    expect(() =>
      uiWorkflowToApiPrompt({
        nodes: [{ id: 1, type: 'KSampler', widgets_values: [1] }],
        definitions: { subgraphs: [{ id: 'sg-1', nodes: [] }] }
      })
    ).toThrow(/subgraph/i)
    expect(() =>
      toApiPrompt({ nodes: [{ id: 1, type: 'SubgraphNode', widgets_values: [] }] })
    ).toThrow(/subgraph/i)
    // Empty definitions (emitted by newer frontends without subgraphs) are fine.
    expect(
      toApiPrompt({
        nodes: [{ id: 1, type: 'SaveImage', widgets_values: ['out'] }],
        definitions: { subgraphs: [] }
      })['1'].class_type
    ).toBe('SaveImage')
  })

  it('returns null when a muted node has no usable input link', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 3,
          type: 'KSampler',
          mode: 2,
          inputs: [{ name: 'model', link: null }],
          widgets_values: []
        },
        {
          id: 5,
          type: 'VAEDecode',
          inputs: [{ name: 'samples', link: 101 }],
          widgets_values: []
        }
      ],
      links: [[101, 3, 0, 5, 0, 'MODEL']]
    })
    expect(api['5'].inputs.samples).toBeUndefined()

    const missingPrev = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 3,
          type: 'KSampler',
          mode: 4,
          inputs: [{ name: 'model', link: 888 }],
          widgets_values: []
        },
        {
          id: 5,
          type: 'VAEDecode',
          inputs: [{ name: 'samples', link: 101 }],
          widgets_values: []
        }
      ],
      links: [[101, 3, 0, 5, 0, 'MODEL']]
    })
    expect(missingPrev['5'].inputs.samples).toBeUndefined()

    // muted node with no inputs array at all
    const noInputs = uiWorkflowToApiPrompt({
      nodes: [
        { id: 3, type: 'KSampler', mode: 2, widgets_values: [] },
        {
          id: 5,
          type: 'VAEDecode',
          inputs: [{ name: 'samples', link: 101 }],
          widgets_values: []
        }
      ],
      links: [[101, 3, 0, 5, 0, 'MODEL']]
    })
    expect(noInputs['5'].inputs.samples).toBeUndefined()
  })

  it('drops Reroute with missing input link or missing previous node', () => {
    const noInput = uiWorkflowToApiPrompt({
      nodes: [
        { id: 11, type: 'Reroute', inputs: [] },
        {
          id: 3,
          type: 'KSampler',
          inputs: [{ name: 'model', link: 101 }],
          widgets_values: [1, 'fixed', 10, 7, 'euler', 'normal', 1]
        }
      ],
      links: [[101, 11, 0, 3, 0, 'MODEL']]
    })
    expect(noInput['3'].inputs.model).toBeUndefined()

    const missingPrev = uiWorkflowToApiPrompt({
      nodes: [
        { id: 11, type: 'Reroute', inputs: [{ name: 'input', link: 999 }] },
        {
          id: 3,
          type: 'KSampler',
          inputs: [{ name: 'model', link: 101 }],
          widgets_values: [1, 'fixed', 10, 7, 'euler', 'normal', 1]
        }
      ],
      links: [[101, 11, 0, 3, 0, 'MODEL']]
    })
    expect(missingPrev['3'].inputs.model).toBeUndefined()
  })

  it('breaks cyclic Reroute chains instead of hanging', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        { id: 1, type: 'Reroute', inputs: [{ name: 'input', link: 201 }] },
        { id: 2, type: 'Reroute', inputs: [{ name: 'input', link: 202 }] },
        {
          id: 3,
          type: 'KSampler',
          inputs: [{ name: 'model', link: 203 }],
          widgets_values: [1, 'fixed', 10, 7, 'euler', 'normal', 1]
        }
      ],
      links: [
        [201, 2, 0, 1, 0, 'MODEL'],
        [202, 1, 0, 2, 0, 'MODEL'],
        [203, 1, 0, 3, 0, 'MODEL']
      ]
    })
    expect(api['3'].inputs.model).toBeUndefined()
    expect(api['3'].inputs.seed).toBe(1)
  })

  it('does not shift values when some widgets became linked inputs', () => {
    // seed is converted to an input widget → widget-backed names would be partial
    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 3,
          type: 'KSampler',
          inputs: [
            { name: 'seed', link: 50, widget: { name: 'seed' } },
            { name: 'model', link: 1 },
            { name: 'positive', link: 2 },
            { name: 'negative', link: 3 },
            { name: 'latent_image', link: 4 }
          ],
          widgets_values: [12345, 'randomize', 20, 8.0, 'euler', 'normal', 1.0]
        },
        {
          id: 9,
          type: 'SeedNode',
          widgets_values: [999]
        }
      ],
      links: [[50, 9, 0, 3, 0, 'INT']]
    })
    expect(api['3'].inputs.seed).toEqual(['9', 0])
    expect(api['3'].inputs.steps).toBe(20)
    expect(api['3'].inputs.cfg).toBe(8.0)
    expect(api['3'].inputs.sampler_name).toBe('euler')
    expect(api['3'].inputs.scheduler).toBe('normal')
    expect(api['3'].inputs.denoise).toBe(1.0)
  })

  it('maps loader widgets for types without widgets metadata', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        { id: 1, type: 'ControlNetLoader', widgets_values: ['control_v11p.pth'] },
        { id: 2, type: 'UpscaleModelLoader', widgets_values: ['4x-UltraSharp.pth'] },
        { id: 3, type: 'LoadImageMask', widgets_values: ['mask.png', 'alpha'] },
        { id: 4, type: 'SAMLoader', widgets_values: ['sam_vit_b.pth', 'AUTO'] }
      ]
    })
    expect(api['1'].inputs.control_net_name).toBe('control_v11p.pth')
    expect(api['2'].inputs.model_name).toBe('4x-UltraSharp.pth')
    expect(api['3'].inputs.image).toBe('mask.png')
    expect(api['3'].inputs.channel).toBe('alpha')
    expect(api['4'].inputs.model_name).toBe('sam_vit_b.pth')
    expect(api['4'].inputs.device_mode).toBe('AUTO')
  })

  it('fills leftover widgets into unlinked inputs without throwing', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 5,
          type: 'CustomUnknownNode',
          inputs: [
            { name: 'strength', link: null, type: 'FLOAT' },
            { name: 'mode', link: null, type: 'STRING' }
          ],
          widgets_values: [0.75, 'soft']
        }
      ]
    })
    expect(api['5'].inputs.strength).toBe(0.75)
    expect(api['5'].inputs.mode).toBe('soft')
  })

  it('uses node.widgets name metadata when no builtin order', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 1,
          type: 'CustomMetaNode',
          widgets: [{ name: 'alpha' }, { name: 'beta' }, { name: 'upload' }, { name: '' }],
          widgets_values: [10, 'x', 'f.png']
        }
      ]
    })
    expect(api['1'].inputs.alpha).toBe(10)
    expect(api['1'].inputs.beta).toBe('x')
    expect(api['1'].inputs).not.toHaveProperty('upload')
  })

  it('maps widget-backed input names only when count matches values', () => {
    const full = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 1,
          type: 'CustomWidgetBacked',
          inputs: [
            { name: 'a', widget: { name: 'a' } },
            { name: 'b', widget: { name: 'b' } }
          ],
          widgets_values: [1, 2]
        }
      ]
    })
    expect(full['1'].inputs.a).toBe(1)
    expect(full['1'].inputs.b).toBe(2)

    // Partial widget-backed names must NOT shift the full widgets_values list
    const partial = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 2,
          type: 'CustomPartial',
          inputs: [{ name: 'only', widget: { name: 'only' } }],
          widgets_values: [1, 2]
        }
      ]
    })
    expect(partial['2'].inputs.only).toBe(1)
    expect(partial['2'].inputs).not.toHaveProperty('b')
  })

  it('covers widgetValueMatchesType edges through leftover fill', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        { id: 1, type: 'T1', inputs: [{ name: 'a', type: 'INT' }], widgets_values: [null] },
        { id: 2, type: 'T2', inputs: [{ name: 'a' }], widgets_values: ['x'] },
        { id: 3, type: 'T3', inputs: [{ name: 'a', type: 'STRING' }], widgets_values: [1] },
        { id: 4, type: 'T4', inputs: [{ name: 'a', type: 'INT' }], widgets_values: [true] },
        { id: 5, type: 'T5', inputs: [{ name: 'a', type: 'INT' }], widgets_values: ['x'] },
        { id: 6, type: 'T6', inputs: [{ name: 'a', type: 'INT' }], widgets_values: [{ x: 1 }] },
        { id: 7, type: 'T7', inputs: [{ name: 'a', type: 'FLOAT' }], widgets_values: [1.5] },
        { id: 8, type: 'T8', inputs: [{ name: 'a', type: 'NUMBER' }], widgets_values: [2] },
        { id: 9, type: 'T9', inputs: [{ name: 'a', type: 'SEED' }], widgets_values: [3] },
        { id: 10, type: 'T10', inputs: [{ name: 'a', type: 'BOOL' }], widgets_values: [true] },
        { id: 11, type: 'T11', inputs: [{ name: 'a', type: 'BOOLEAN' }], widgets_values: [false] },
        { id: 12, type: 'T12', inputs: [{ name: 'a', type: 'LATENT' }], widgets_values: ['s'] },
        {
          id: 13,
          type: 'T13',
          inputs: [
            { name: 'a', type: 'INT' },
            { name: 'b', type: 'INT' }
          ],
          widgets_values: [{ x: 1 }]
        }
      ]
    })
    expect(api['1'].inputs.a).toBeNull()
    expect(api['2'].inputs.a).toBe('x')
    // number vs STRING → deferred second pass
    expect(api['3'].inputs.a).toBe(1)
    expect(api['4'].inputs.a).toBe(true)
    expect(api['5'].inputs.a).toBe('x')
    expect(api['6'].inputs.a).toEqual({ x: 1 })
    expect(api['7'].inputs.a).toBe(1.5)
    expect(api['8'].inputs.a).toBe(2)
    expect(api['9'].inputs.a).toBe(3)
    expect(api['10'].inputs.a).toBe(true)
    expect(api['11'].inputs.a).toBe(false)
    expect(api['12'].inputs.a).toBe('s')
    // deferred loop breaks when leftovers run out
    expect(api['13'].inputs.a).toEqual({ x: 1 })
    expect(api['13'].inputs).not.toHaveProperty('b')
  })

  it('skips empty widgets_values and UI-only leftover candidates', () => {
    const empty = uiWorkflowToApiPrompt({
      nodes: [{ id: 1, type: 'CustomEmpty', widgets_values: [] }]
    })
    expect(empty['1'].inputs).toEqual({})

    // missing widgets_values falls back to []
    const missing = uiWorkflowToApiPrompt({
      nodes: [{ id: 3, type: 'CustomMissing', inputs: [{ name: 'a', type: 'INT' }] }]
    })
    expect(missing['3'].inputs).toEqual({})

    const uiOnly = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 2,
          type: 'CustomUiOnly',
          inputs: [
            { name: 'upload', type: 'STRING' },
            { name: 'real', type: 'STRING' }
          ],
          widgets_values: ['a', 'b']
        }
      ]
    })
    expect(uiOnly['2'].inputs).not.toHaveProperty('upload')
    expect(uiOnly['2'].inputs.real).toBe('a')
  })

  it('falls back to input name when widget metadata name is blank', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 1,
          type: 'CustomBlankWidgetName',
          inputs: [{ name: 'fromInput', widget: { name: '' } }],
          widgets_values: ['v']
        }
      ]
    })
    expect(api['1'].inputs.fromInput).toBe('v')
  })

  it('uses empty builtin widget order as a no-match (PreviewImage)', () => {
    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 1,
          type: 'PreviewImage',
          inputs: [{ name: 'images', type: 'IMAGE' }],
          widgets_values: ['ignored']
        }
      ]
    })
    expect(api['1'].class_type).toBe('PreviewImage')
    expect(api['1'].inputs.images).toBe('ignored')
  })
})

describe('toApiPrompt wrappers', () => {
  it('unwraps prompt / workflow wrappers', () => {
    const api = toApiPrompt({
      prompt: { '1': { class_type: 'SaveImage', inputs: {} } }
    })
    expect(api['1']).toBeTruthy()
    expect(() => toApiPrompt({ foo: 1 })).toThrow()
  })

  it('converts UI workflows and unwraps workflow wrapper', () => {
    const fromUi = toApiPrompt({
      nodes: [{ id: 1, type: 'SaveImage', widgets_values: ['out'] }]
    })
    expect(fromUi['1'].class_type).toBe('SaveImage')

    const fromWrapper = toApiPrompt({
      workflow: { nodes: [{ id: 2, type: 'CLIPTextEncode', widgets_values: ['hi'] }] }
    })
    expect(fromWrapper['2'].inputs.text).toBe('hi')

    expect(() => toApiPrompt({ nodes: [{ id: 1, type: 'Note' }] })).toThrow(/no executable nodes/i)
  })

  it('ignores malformed link table entries and empty graphs', () => {
    const empty = uiWorkflowToApiPrompt({ nodes: [] })
    expect(empty).toEqual({})

    const noNodes = uiWorkflowToApiPrompt({})
    expect(noNodes).toEqual({})

    const api = uiWorkflowToApiPrompt({
      nodes: [
        {
          id: 3,
          type: 'KSampler',
          inputs: [{ name: 'model', link: 1 }],
          widgets_values: [1, 'fixed', 10, 7, 'euler', 'normal', 1]
        }
      ],
      links: [[1, 2], 'bad', null, 42] as never
    })
    expect(api['3'].inputs.model).toBeUndefined()
    expect(api['3'].inputs.seed).toBe(1)
  })
})

describe('seed application', () => {
  const prompt = {
    a: { class_type: 'KSampler', inputs: { seed: 1, noise_seed: 2 } },
    b: { class_type: 'KSamplerAdvanced', inputs: { noise_seed: 9 } }
  }

  it('sets seed and noise_seed', () => {
    const out = applySeedToPrompt(structuredClone(prompt), 77)
    expect(out.a.inputs.seed).toBe(77)
    expect(out.a.inputs.noise_seed).toBe(77)
    expect(out.b.inputs.noise_seed).toBe(77)
  })

  it('iterations get different seeds', () => {
    const s0 = applySeedForIteration(structuredClone(prompt), 100, 0)
    const s1 = applySeedForIteration(structuredClone(prompt), 100, 1)
    expect(s0.a.inputs.seed).toBe(100)
    expect(s1.a.inputs.seed).toBe(101)
  })

  it('skips nodes without numeric seed fields', () => {
    const out = applySeedToPrompt(
      {
        a: { class_type: 'X', inputs: { seed: 'nope', noise_seed: 'nope' } },
        b: { class_type: 'Y' } as never
      },
      55
    )
    expect(out.a.inputs.seed).toBe('nope')
    expect(out.a.inputs.noise_seed).toBe('nope')
    expect(out.b.inputs).toBeUndefined()
  })
})
