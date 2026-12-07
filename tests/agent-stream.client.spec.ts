// @vitest-environment jsdom
/**
 * rex 后端的 geometry 帧：本地终端该跟着改成什么尺寸。
 * 这段决策决定 DSH 与 Rex 之间会不会为了尺寸来回拉扯，所以单独锁口径。
 */
import { describe, expect, it } from 'vitest'
import { geometryTarget, type StreamFrame } from '../src/client/agent-stream.ts'

const info = {
  id: 'session-1:qoder',
  agentId: 'qoder',
  displayName: 'Qoder',
  command: 'qoder',
  state: 'running' as const,
  exitCode: null,
  error: '',
  backend: 'rex' as const,
  backendNote: '',
}

const snapshot: StreamFrame = {
  type: 'snapshot',
  sequence: 1,
  screen: '',
  info: { ...info, launch: 'qoder', cwd: '/tmp', cols: 80, rows: 24, backendNote: '' },
  writable: true,
  environment: { cwd: '/tmp', maxCols: 500, maxRows: 200, scrollback: 2000, maxInputBytes: 1, maxBufferedBytes: 1 },
}

const geometry = (cols: number, rows: number): StreamFrame => ({ type: 'geometry', sequence: 2, cols, rows })

describe('geometryTarget', () => {
  it('不是 geometry 帧就不动尺寸', () => {
    expect(geometryTarget(snapshot, { cols: 80, rows: 24 })).toBeNull()
    expect(geometryTarget({ type: 'output', sequence: 2, data: 'x' }, { cols: 80, rows: 24 })).toBeNull()
    expect(geometryTarget({ type: 'state', info: snapshot.info, writable: true }, { cols: 80, rows: 24 })).toBeNull()
  })

  it('尺寸没变就不动：重复的 geometry 帧不会触发多余的 resize', () => {
    expect(geometryTarget(geometry(80, 24), { cols: 80, rows: 24 })).toBeNull()
  })

  it('按对面报告的实际尺寸走，不做 80×24 的下限钳制', () => {
    expect(geometryTarget(geometry(120, 40), { cols: 80, rows: 24 })).toEqual({ cols: 120, rows: 40 })
    expect(geometryTarget(geometry(20, 5), { cols: 80, rows: 24 })).toEqual({ cols: 20, rows: 5 })
  })

  it('非法的维度保持现状，另一维照常更新', () => {
    for (const bad of [0, -1, Number.NaN, 3.5, Number.POSITIVE_INFINITY]) {
      expect(geometryTarget(geometry(bad, 40), { cols: 80, rows: 24 }), 'cols=' + String(bad)).toEqual({ cols: 80, rows: 40 })
      expect(geometryTarget(geometry(100, bad), { cols: 80, rows: 24 }), 'rows=' + String(bad)).toEqual({ cols: 100, rows: 24 })
    }
    expect(geometryTarget(geometry(0, 0), { cols: 80, rows: 24 })).toBeNull()
  })

  it('超过本地上限的尺寸压到上限（与宿主 LIMITS 一致）', () => {
    expect(geometryTarget(geometry(1000, 1000), { cols: 80, rows: 24 })).toEqual({ cols: 500, rows: 200 })
  })
})
