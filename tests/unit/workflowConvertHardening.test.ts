import { describe, expect, it } from 'vitest'
import {
  SUBGRAPH_UNSUPPORTED_MESSAGE,
  applyParamOverrides,
  buildIterationPrompt,
  isApiPrompt,
  subgraphWorkflowError,
  toApiPrompt,
  uiWorkflowToApiPrompt
} from '../../src/main/services/workflowConvert'

type AnyNode = Record<string, unknown>
const api = { '1': { class_type: 'KSampler', inputs: { seed: 1 } } }

function ui(nodes: AnyNode[], links: unknown[] = []): AnyNode {
  return { nodes, links }
}

function targetWithLink(link: number, extra: Record<string, unknown> = {}): AnyNode {
  return {
    id: 10,
    type: 'TestTarget',
    inputs: [{ name: 'value', type: 'INT', link }],
    ...extra
  }
}

describe('subgraph detection edge coverage', () => {
  it('handles all definitions/value shapes', () => {
    expect(subgraphWorkflowError(null)).toBeNull()
    expect(subgraphWorkflowError([])).toBeNull()
    expect(subgraphWorkflowError({ nodes: [] })).toBeNull()
    expect(subgraphWorkflowError({ nodes: [], definitions: [] })).toBeNull()
    expect(subgraphWorkflowError({ nodes: [], definitions: [{}] })).toBe(
      SUBGRAPH_UNSUPPORTED_MESSAGE
    )
    expect(subgraphWorkflowError({ nodes: [], definitions: { subgraphs: [] } })).toBeNull()
    expect(subgraphWorkflowError({ nodes: [], definitions: { subgraphs: [{}] } })).toBe(
      SUBGRAPH_UNSUPPORTED_MESSAGE
    )
    expect(subgraphWorkflowError({ nodes: [], definitions: { other: {} } })).toBeNull()
    expect(subgraphWorkflowError({ nodes: [], definitions: { other: [] } })).toBeNull()
    expect(subgraphWorkflowError({ nodes: [], definitions: { other: [1] } })).toBe(
      SUBGRAPH_UNSUPPORTED_MESSAGE
    )
    expect(subgraphWorkflowError({ nodes: [], definitions: { other: 'x' } })).toBe(
      SUBGRAPH_UNSUPPORTED_MESSAGE
    )
    expect(subgraphWorkflowError({ nodes: [], definitions: '' })).toBeNull()
    expect(subgraphWorkflowError({ nodes: [], definitions: 'x' })).toBe(
      SUBGRAPH_UNSUPPORTED_MESSAGE
    )
    expect(subgraphWorkflowError({ nodes: [], definitions: 0 })).toBe(SUBGRAPH_UNSUPPORTED_MESSAGE)
  })

  it('handles node/type/property and recursive wrapper variants plus cycles', () => {
    expect(subgraphWorkflowError([])).toBeNull()
    const cyc: AnyNode = { nodes: [] }
    cyc.workflow = cyc
    expect(subgraphWorkflowError(cyc)).toBeNull()
    const cycNoNodes: AnyNode = {}
    cycNoNodes.workflow = cycNoNodes
    expect(subgraphWorkflowError(cycNoNodes)).toBeNull()

    expect(
      subgraphWorkflowError({
        nodes: [null, { id: 1, type: 123 }, { id: 2, type: 'Normal' }]
      })
    ).toBeNull()
    expect(subgraphWorkflowError({ nodes: [{ id: 1, type: 'subgraphNode' }] })).toBe(
      SUBGRAPH_UNSUPPORTED_MESSAGE
    )
    expect(
      subgraphWorkflowError({
        nodes: [{ id: 1, type: 'X', properties: { subgraph: 'id' } }]
      })
    ).toBe(SUBGRAPH_UNSUPPORTED_MESSAGE)
    expect(
      subgraphWorkflowError({
        nodes: [{ id: 1, type: 'X', properties: { subgraphId: {} } }]
      })
    ).toBeNull()
    expect(
      subgraphWorkflowError({
        nodes: [{ id: 1, type: 'X', properties: { subgraphId: { id: 'x' } } }]
      })
    ).toBe(SUBGRAPH_UNSUPPORTED_MESSAGE)
    expect(
      subgraphWorkflowError({
        nodes: [{ id: 1, type: 'X', properties: [] }]
      })
    ).toBeNull()
    expect(
      subgraphWorkflowError({
        nodes: [{ id: 1, type: 'X', properties: { subgraph: '' } }]
      })
    ).toBeNull()
    expect(subgraphWorkflowError({ workflow: { definitions: { subgraphs: [{}] } } })).toBe(
      SUBGRAPH_UNSUPPORTED_MESSAGE
    )
    expect(subgraphWorkflowError({ prompt: { nodes: [{ id: 1, type: 'subgraph' }] } })).toBe(
      SUBGRAPH_UNSUPPORTED_MESSAGE
    )
  })

  it('rejects unsupported subgraphs through conversion entry points', () => {
    const bad = { nodes: [{ id: 1, type: 'SubgraphNode' }] }
    expect(() => uiWorkflowToApiPrompt(bad)).toThrow(SUBGRAPH_UNSUPPORTED_MESSAGE)
    expect(() => toApiPrompt(bad)).toThrow(SUBGRAPH_UNSUPPORTED_MESSAGE)
  })
})

describe('format validation and wrappers', () => {
  it('validates API prompt shape and wrapper recursion', () => {
    expect(isApiPrompt(null)).toBe(false)
    expect(isApiPrompt({})).toBe(false)
    expect(isApiPrompt({ n: { class_type: 1, inputs: {} } })).toBe(false)
    expect(isApiPrompt({ n: { class_type: 'X' } })).toBe(false)
    expect(isApiPrompt(api)).toBe(true)
    expect(toApiPrompt({ prompt: api })).toBe(api)
    expect(toApiPrompt({ workflow: { nodes: [{ id: 1, type: 'X' }] } })).toHaveProperty('1')
    expect(() => toApiPrompt({ prompt: null, workflow: null })).toThrow(/Unrecognized workflow/i)
  })

  it('rejects empty/executable-less UI graphs and unknown formats', () => {
    expect(() => toApiPrompt({ nodes: [] })).toThrow(/empty/i)
    expect(() => toApiPrompt({ nodes: [{ id: 1, type: 'Note' }] })).toThrow(/no executable/i)
    expect(() => toApiPrompt('bad')).toThrow(/Unrecognized workflow/i)
    expect(() => toApiPrompt({ other: 1 })).toThrow(/Unrecognized workflow/i)
  })
})

describe('widget mapping and primitives', () => {
  it('handles known order, widgets metadata, widget-backed inputs and leftovers', () => {
    const viaWidgets = uiWorkflowToApiPrompt(
      ui([
        {
          id: 1,
          type: 'UnknownNode',
          widgets: [{ name: 'a' }, { name: '' }],
          widgets_values: ['x', 'y'],
          inputs: [{ name: 'b', type: 'STRING' }]
        }
      ])
    )
    expect(viaWidgets['1'].inputs).toMatchObject({ a: 'x', b: 'y' })

    const viaInputWidget = uiWorkflowToApiPrompt(
      ui([
        {
          id: 2,
          type: 'UnknownNode2',
          inputs: [
            { name: 'first', type: 'STRING', widget: { name: 'first' } },
            { name: 'second', type: 'INT', widget: { name: 'second' } }
          ],
          widgets_values: ['s', 3]
        }
      ])
    )
    expect(viaInputWidget['2'].inputs).toEqual({ first: 's', second: 3 })

    const viaWidgetNameFallback = uiWorkflowToApiPrompt(
      ui([
        {
          id: 21,
          type: 'UnknownNode3',
          inputs: [
            { name: 'one', type: 'STRING', widget: {} },
            { name: 'two', type: 'INT', widget: {} }
          ],
          widgets_values: ['a', 2]
        }
      ])
    )
    expect(viaWidgetNameFallback['21'].inputs).toEqual({ one: 'a', two: 2 })

    const viaLeftover = uiWorkflowToApiPrompt(
      ui([
        {
          id: 3,
          type: 'PreviewImage',
          widgets: [{ name: 'alpha' }],
          inputs: [
            { name: 'alpha', type: 'INT' },
            { name: 'beta', type: 'STRING' },
            { name: 'gamma', type: 'STRING' }
          ],
          widgets_values: [5, 'str', 'tail']
        }
      ])
    )
    expect(viaLeftover['3'].inputs).toMatchObject({ alpha: 5, beta: 'str', gamma: 'tail' })
  })

  it('maps object widgets with order, unsafe/key filters, linked and undefined values', () => {
    const values = {
      seed: 7,
      steps: 20,
      control_after_generate: 'fixed',
      unknownKey: 'ok',
      bad: undefined
    }
    const out = uiWorkflowToApiPrompt(
      ui(
        [
          { id: 1, type: 'PrimitiveNode', widgets_values: [99] },
          {
            id: 2,
            type: 'KSampler',
            inputs: [{ name: 'steps', type: 'INT', link: 1 }],
            widgets_values: values
          }
        ],
        [[1, 1, 0, 2, 1, 'INT']]
      )
    )
    expect(out['2'].inputs).toMatchObject({ seed: 7, steps: 99, unknownKey: 'ok' })
    expect(out['2'].inputs).not.toHaveProperty('control_after_generate')
    expect(out['2'].inputs).not.toHaveProperty('bad')

    const widgetOrdered = uiWorkflowToApiPrompt(
      ui([
        {
          id: 3,
          type: 'Unknown',
          widgets: [{ name: 'one' }, null],
          widgets_values: { one: 1, two: 2 }
        }
      ])
    )
    expect(widgetOrdered['3'].inputs).toEqual({ one: 1, two: 2 })

    const widgetsUndefined = uiWorkflowToApiPrompt(
      ui([
        {
          id: 4,
          type: 'KSampler',
          widgets_values: { seed: 1, constructor: 'drop', '': 'drop', '  ': 'ok' }
        }
      ])
    )
    expect(widgetsUndefined['4'].inputs).toEqual({ seed: 1, '  ': 'ok' })

    const noWidgetOrder = uiWorkflowToApiPrompt(
      ui([
        {
          id: 5,
          type: 'UnknownMap',
          widgets_values: { only: 1 },
          widgets: [{ name: 'only' }]
        }
      ])
    )
    expect(noWidgetOrder['5'].inputs).toEqual({ only: 1 })
  })

  it('extracts primitive values from arrays, maps, widget metadata and properties', () => {
    const cases: Array<[AnyNode, unknown]> = [
      [{ id: 1, type: 'PrimitiveNode', widgets_values: { value: 11 } }, 11],
      [{ id: 1, type: 'PrimitiveNode', widgets_values: { text: 'txt' } }, 'txt'],
      [
        {
          id: 1,
          type: 'PrimitiveNode',
          widgets_values: { foo: 'bar' },
          widgets: [{ name: 'foo' }]
        },
        'bar'
      ],
      [
        {
          id: 1,
          type: 'PrimitiveNode',
          widgets_values: { control_after_generate: 'x', zz: 'fallback' }
        },
        'fallback'
      ],
      [{ id: 1, type: 'PrimitiveNode', properties: { value: 'prop' } }, 'prop'],
      [
        { id: 1, type: 'PrimitiveNode', widgets_values: { control_after_generate: 'x' } },
        undefined
      ],
      [{ id: 1, type: 'PrimitiveNode', properties: { other: 1 } }, undefined]
    ]
    for (let i = 0; i < cases.length; i++) {
      const [primitive, expected] = cases[i]
      const out = uiWorkflowToApiPrompt(
        ui(
          [
            primitive as AnyNode,
            targetWithLink(1),
            {
              id: 2,
              type: 'Reroute',
              inputs: [{ name: 'x', link: 1 }],
              outputs: [{ links: [2] }]
            }
          ],
          [
            [1, 1, 0, 10, 0, 'INT'],
            [2, 2, 0, 10, 0, 'INT']
          ]
        )
      )
      expect(out['10'].inputs.value).toBe(expected)
      if (expected === undefined) expect(out['10'].inputs).toEqual({})
    }

    const empty = uiWorkflowToApiPrompt(
      ui(
        [
          { id: 1, type: 'PrimitiveNode', widgets_values: [] },
          targetWithLink(1),
          { id: 2, type: 'PrimitiveNode' },
          { id: 3, type: 'TestTarget', inputs: [{ name: 'x', link: 2 }] }
        ],
        [
          [1, 1, 0, 10, 0],
          [2, 2, 0, 3, 0]
        ]
      )
    )
    expect(empty['10'].inputs).toEqual({})
    expect(empty['3'].inputs).toEqual({})
  })

  it('keeps API inputs safe from prototype keys and empty names', () => {
    const node: AnyNode = {
      id: 1,
      type: 'TestTarget',
      inputs: [
        { name: '__proto__', link: 1 },
        { name: '', link: 1 }
      ]
    }
    const out = uiWorkflowToApiPrompt(
      ui(
        [
          { id: 9, type: 'PrimitiveNode', widgets_values: [1] },
          node,
          { id: 2, type: 'PrimitiveNode', widgets_values: [2] }
        ],
        [
          [1, 9, 0, 1, 0],
          [2, 2, 0, 1, 1]
        ]
      )
    )
    expect(Object.prototype.hasOwnProperty.call(out['1'].inputs, '__proto__')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(out['1'].inputs, '')).toBe(false)
    expect(Object.getPrototypeOf(out['1'].inputs)).toBe(Object.prototype)
  })
})

describe('reroute, bypass and link resolution', () => {
  it('drops muted/cycle/missing origins and follows reroutes with link types', () => {
    const out = uiWorkflowToApiPrompt(
      ui(
        [
          { id: 1, type: 'Reroute', inputs: [{ link: null }] },
          { id: 2, type: 'Reroute', inputs: [{ link: 9 }] },
          { id: 3, type: 'Reroute', inputs: [{ link: 4 }] },
          { id: 4, type: 'Reroute', inputs: [{ link: 3 }] },
          { id: 5, type: 'Source', mode: 2 },
          { id: 6, type: 'Note' },
          targetWithLink(1),
          { id: 11, type: 'TestTarget', inputs: [{ name: 'a', link: 2 }] },
          { id: 12, type: 'TestTarget', inputs: [{ name: 'b', link: 3 }] },
          { id: 13, type: 'TestTarget', inputs: [{ name: 'c', link: 5 }] },
          { id: 14, type: 'TestTarget', inputs: [{ name: 'd', link: 6 }] }
        ],
        [
          [1, 1, 0, 10, 0],
          [2, 2, 0, 11, 0],
          [3, 3, 0, 12, 0],
          [4, 4, 0, 3, 0],
          [5, 5, 0, 13, 0],
          [6, 6, 0, 14, 0]
        ]
      )
    )
    expect(out['10'].inputs).toEqual({})
    expect(out['11'].inputs).toEqual({})
    expect(out['12'].inputs).toEqual({})
    expect(out['13'].inputs).toEqual({})
    expect(out['14'].inputs).toEqual({})
    expect(out['5']).toBeUndefined()
    expect(out['6']).toBeUndefined()
  })

  it('routes bypassed nodes by type when metadata exists and clamps same-index otherwise', () => {
    const out = uiWorkflowToApiPrompt(
      ui(
        [
          { id: 1, type: 'SourceImage', outputs: [{ type: 'IMAGE' }] },
          {
            id: 2,
            type: 'BypassEmptyInputs',
            mode: 4,
            inputs: [],
            outputs: [{ type: 'IMAGE' }]
          },
          {
            id: 3,
            type: 'BypassTyped',
            mode: 4,
            outputs: [{ type: 'IMAGE' }],
            inputs: [
              { name: 'a', type: 'MASK', link: 2 },
              { name: 'b', type: 'IMAGE,MASK', link: 1 }
            ]
          },
          {
            id: 4,
            type: 'BypassSame',
            mode: 4,
            outputs: [{ type: 'IMAGE' }],
            inputs: [{ name: 'image', type: 'IMAGE', link: 1 }]
          },
          {
            id: 5,
            type: 'BypassNone',
            mode: 4,
            outputs: [{ type: 'IMAGE' }],
            inputs: [{ name: 'other', type: 'MASK', link: null }]
          },
          { id: 6, type: 'BypassNoType', mode: 4, inputs: [{ name: 'x', link: 1 }] },
          { id: 7, type: 'BypassMissingPrev', mode: 4, inputs: [{ name: 'x', link: 7 }] },
          { id: 8, type: 'BypassMissingPrev', mode: 4, inputs: [{ name: 'x', link: 8 }] },
          { id: 9, type: 'BypassNoTypeMissing', mode: 4, inputs: [{ name: 'x', link: null }] }
        ],
        [
          [1, 1, 0, 3, 0, 'IMAGE'],
          [2, 99, 0, 3, 0, 'MASK'],
          [3, 4, 0, 20, 0, 'IMAGE'],
          [4, 5, 0, 21, 0, 'IMAGE'],
          [5, 6, 0, 22, 0, 'IMAGE'],
          [7, 7, 0, 23, 0, 'IMAGE'],
          [8, 8, 0, 24, 0, 'IMAGE'],
          [9, 9, 0, 25, 0, 'IMAGE']
        ]
      )
    )
    expect(out['3']).toBeUndefined()
    expect(out['10']).toBeUndefined()
    expect(out['20']).toBeUndefined()
    expect(out['1'].inputs).toEqual({})
  })

  it('resolves direct targets through bypassed nodes and rejects missing links', () => {
    const out = uiWorkflowToApiPrompt(
      ui(
        [
          { id: 1, type: 'SourceImage', outputs: [{ type: 'IMAGE' }] },
          {
            id: 2,
            type: 'BypassTyped',
            mode: 4,
            outputs: [{ type: 'IMAGE' }],
            inputs: [
              { name: 'mask', type: 'MASK', link: null },
              { name: 'img', type: 'IMAGE', link: 1 }
            ]
          },
          {
            id: 3,
            type: 'BypassSame',
            mode: 4,
            outputs: [{ type: 'IMAGE' }],
            inputs: [{ name: 'image', type: 'IMAGE', link: 1 }]
          },
          {
            id: 4,
            type: 'BypassNoType',
            mode: 4,
            inputs: [
              { name: 'x', link: 1 },
              { name: 'y', link: null }
            ]
          },
          {
            id: 5,
            type: 'BypassNone',
            mode: 4,
            outputs: [{ type: 'MASK' }],
            inputs: [{ name: 'other', type: 'IMAGE', link: 1 }]
          },
          { id: 6, type: 'BypassEmpty', mode: 4, outputs: [{ type: 'IMAGE' }], inputs: [] },
          targetWithLink(2),
          { id: 11, type: 'TestTarget', inputs: [{ name: 'same', link: 3 }] },
          { id: 12, type: 'TestTarget', inputs: [{ name: 'untyped', link: 4 }] },
          { id: 13, type: 'TestTarget', inputs: [{ name: 'none', link: 5 }] },
          { id: 14, type: 'TestTarget', inputs: [{ name: 'empty', link: 6 }] },
          { id: 15, type: 'TestTarget', inputs: [{ name: 'missing', link: 16 }] },
          { id: 16, type: 'BypassBadLink', mode: 4, inputs: [{ name: 'x', link: 99 }] },
          { id: 17, type: 'TestTarget', inputs: [{ name: 'bad', link: 18 }] },
          { id: 18, type: 'BypassNoOut', mode: 4, inputs: [{ name: 'x', link: 1 }] },
          { id: 19, type: 'TestTarget', inputs: [{ name: 'out', link: 20 }] },
          { id: 20, type: 'BypassNoOut', mode: 4, inputs: [{ name: 'x', link: 99 }] }
        ],
        [
          [1, 1, 0, 2, 1, 'IMAGE'],
          [2, 2, 0, 10, 0, 'IMAGE'],
          [3, 3, 0, 11, 0, 'IMAGE'],
          [4, 4, 0, 12, 0, ''],
          [5, 5, 0, 13, 0, 'MASK'],
          [6, 6, 0, 14, 0, 'IMAGE'],
          [7, 16, 0, 15, 0, 'IMAGE'],
          [8, 18, 0, 17, 0, 'IMAGE'],
          [9, 20, 0, 19, 0, 'IMAGE']
        ]
      )
    )
    expect(out['10'].inputs.value).toEqual(['1', 0])
    expect(out['11'].inputs.same).toEqual(['1', 0])
    expect(out['12'].inputs.untyped).toEqual(['1', 0])
    expect(out['13'].inputs).toEqual({})
    expect(out['14'].inputs).toEqual({})
    expect(out['15'].inputs).toEqual({})
    expect(out['17'].inputs).toEqual({})
    expect(out['19'].inputs).toEqual({})
  })

  it('covers bypass outputs without inputs, null same-index and out-of-range slot routing', () => {
    const out = uiWorkflowToApiPrompt(
      ui(
        [
          { id: 1, type: 'SourceImage', outputs: [{ type: 'IMAGE' }] },
          { id: 2, type: 'BypassNoInputs', mode: 4, outputs: [{ type: 'IMAGE' }] },
          {
            id: 3,
            type: 'BypassNullSame',
            mode: 4,
            outputs: [{ type: 'IMAGE' }],
            inputs: [{ name: 'x', type: 'IMAGE', link: null }]
          },
          {
            id: 4,
            type: 'BypassSparse',
            mode: 4,
            outputs: [{ type: 'IMAGE' }],
            inputs: [{ name: 'bad', link: 99 }, undefined, { name: 'good', link: 1 }]
          },
          { id: 5, type: 'TestTarget', inputs: [{ name: 'noinputs', link: 2 }] },
          { id: 6, type: 'TestTarget', inputs: [{ name: 'nullsame', link: 3 }] },
          { id: 7, type: 'TestTarget', inputs: [{ name: 'sparse', link: 4 }] },
          { id: 8, type: 'TestTarget', inputs: [{ name: 'missing', link: 10 }] }
        ],
        [
          [1, 1, 0, 4, 2, 'IMAGE'],
          [2, 2, 0, 5, 0, 'IMAGE'],
          [3, 3, 0, 6, 0, 'IMAGE'],
          [4, 4, 1, 7, 0, 'IMAGE']
        ]
      )
    )
    expect(out['5'].inputs).toEqual({})
    expect(out['6'].inputs).toEqual({})
    expect(out['7'].inputs.sparse).toEqual(['1', 0])
    expect(out['8'].inputs).toEqual({})
  })

  it('handles link arrays with missing fields and malformed links', () => {
    const out = uiWorkflowToApiPrompt(
      ui(
        [
          { id: 1, type: 'Source' },
          { id: 2, type: 'TestTarget', inputs: [{ name: 'x', link: 1 }] }
        ],
        [
          [1, 1], // too short: ignored
          [1, 1, 0],
          [1, 1, 0, 2, 0, 123] // non-string type
        ]
      )
    )
    expect(out['2'].inputs.x).toEqual(['1', 0])
  })
})

describe('prompt transforms and iteration seeds', () => {
  it('ignores nodes without inputs/non-whitelisted/non-numeric values in overrides', () => {
    const prompt = {
      a: { class_type: 'KSampler', inputs: { width: 'text', height: 10 } },
      b: { class_type: 'Other', inputs: { width: 1 } },
      c: { class_type: 'EmptyLatentImage', inputs: undefined }
    } as never
    const out = applyParamOverrides(prompt, { width: 512, height: 256, steps: 10, cfg: 7 })
    expect(out['a'].inputs).toEqual({ width: 'text', height: 256 })
    expect(out['b'].inputs).toEqual({ width: 1 })
  })

  it('covers fixed/increment defaults and random seed modes', () => {
    const fixed = buildIterationPrompt(
      { nodes: [{ id: 1, type: 'Source' }] },
      {
        iteration: 2,
        seedMode: 'fixed'
      }
    )
    expect(fixed.seed).toBe(0)
    const inc = buildIterationPrompt(
      { nodes: [{ id: 1, type: 'Source' }] },
      {
        iteration: 1,
        seedMode: 'increment'
      }
    )
    expect(inc.seed).toBeGreaterThan(0)
    const rand = buildIterationPrompt(
      { nodes: [{ id: 1, type: 'Source' }] },
      {
        iteration: 1,
        seedMode: 'random'
      }
    )
    expect(rand.seed).toBeGreaterThanOrEqual(0)
  })
})
