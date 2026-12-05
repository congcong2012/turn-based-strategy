/**
 * 计划级 rollout（切片 5）：合法性、确定性、预算纪律、机制确实发生、适用边界。
 *
 * 强度结论（planner vs hard / planner vs oracle）不在这里断言 ——
 * 交给 `npm run bench:ai`（见 `docs/ai-bench-rollout.md` §10）。
 */

import { describe, expect, it } from 'vitest'
import { MAX_AI_STEPS, nextCommand } from '../../../src/ai'
import { PLANS, planCommand } from '../../../src/ai/plan'
import { profileFor } from '../../../src/ai/profile'
import type { AiProfile } from '../../../src/ai/profile'
import { mulberry32 } from '../../../src/ai/rng'
import { applyCommand } from '../../../src/game/commands'
import { currentPlayer } from '../../../src/game/state'
import type { Command, GameState } from '../../../src/game/types'
import {
  P1,
  P2,
  addUnit,
  newGame,
  startPlaying,
  startPlaying4,
  testData,
  testData4,
} from '../game/fixtures'

const data = testData()

function planProfile(patch: Partial<AiProfile> = {}): AiProfile {
  return { ...profileFor('planner'), ...patch }
}

/** "双方都有单位、已进入行动阶段"的局面（A 先手） */
function midGame(): GameState {
  return addUnit(startPlaying(newGame(data), data), data, 'spear', P2, 3, 5)
}

describe('计划级 rollout · 合法性与终止性', () => {
  it('planner 整个回合产出的指令全部合法，并以 endTurn 收尾', () => {
    let s = startPlaying(newGame(data), data)
    const rng = mulberry32(7)
    let steps = 0
    let last: Command = { type: 'endTurn' }
    while (steps < MAX_AI_STEPS) {
      const cmd = nextCommand(s, P1, 'planner', data, rng)
      const res = applyCommand(s, P1, cmd, data)
      expect(res.ok, '非法指令：' + JSON.stringify(cmd)).toBe(true)
      if (!res.ok) return
      last = cmd
      s = res.state
      steps += 1
      if (cmd.type === 'endTurn') break
      if (currentPlayer(s) !== P1) break
    }
    expect(last.type).toBe('endTurn')
  })

  it('四个倾向都参与比较（避免计划表被误改成一项）', () => {
    expect(PLANS.map((p) => p.name)).toEqual(['assault', 'expand', 'defend', 'balanced'])
    // balanced 必须是空补丁：它是"不比现状更差"的兜底项
    expect(PLANS[PLANS.length - 1].patch).toEqual({})
  })
})

describe('计划级 rollout · 确定性', () => {
  it('同一局面、同一种子，连续两次决策一致', () => {
    const s = midGame()
    const a = planCommand(s, P1, planProfile(), data, mulberry32(11))
    const b = planCommand(s, P1, planProfile(), data, mulberry32(11))
    expect(a.cmd).toEqual(b.cmd)
    expect(a.plan).toBe(b.plan)
    expect(a.score).toBe(b.score)
  })

  it('走完一整回合仍然收敛（不因计划搜索而卡住）', () => {
    let s = midGame()
    const rng = mulberry32(3)
    for (let i = 0; i < MAX_AI_STEPS; i += 1) {
      const cmd = nextCommand(s, P1, 'planner', data, rng)
      const res = applyCommand(s, P1, cmd, data)
      expect(res.ok).toBe(true)
      if (!res.ok) return
      s = res.state
      if (cmd.type === 'endTurn') return
    }
    throw new Error('一个回合内没有收尾')
  })
})

describe('计划级 rollout · 预算纪律', () => {
  it('实际枚举次数不超过 planBudget', () => {
    const s = midGame()
    const profile = planProfile({ planBudget: 12 })
    const r = planCommand(s, P1, profile, data, mulberry32(5))
    expect(r.generations).toBeLessThanOrEqual(12)
    // 预算吃紧时仍要给出合法指令
    expect(applyCommand(s, P1, r.cmd, data).ok).toBe(true)
  })

  it('planBudget 为 1 时退化成"只算一个倾向"，但仍产出合法指令', () => {
    const s = midGame()
    const r = planCommand(s, P1, planProfile({ planBudget: 1 }), data, mulberry32(9))
    expect(r.generations).toBeLessThanOrEqual(1)
    expect(applyCommand(s, P1, r.cmd, data).ok).toBe(true)
  })
})

describe('计划级 rollout · 适用边界', () => {
  it('多人局退回一步前瞻（与 rollout 同一条规则）', () => {
    const d4 = testData4()
    const s4 = startPlaying4(d4)
    const a = nextCommand(s4, P1, 'planner', d4, mulberry32(1))
    const b = nextCommand(s4, P1, 'hard', d4, mulberry32(1))
    expect(a).toEqual(b)
  })
})
