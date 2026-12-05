/**
 * 计划级 rollout（切片 5）：换**推演粒度** —— 从「一条指令」提升到「一种战略倾向」。
 *
 * 为什么换（`docs/ai-bench-rollout.md` §9 的结论）：前面所有消融（步数 / 宽度 / 评估项）
 * 都不改变决策，说明瓶颈不在旋钮上，而在**决策粒度** ——
 * 一个 ply = 一条指令，所以"深推演"其实只是把**同一单位的几种走位**推演得更细，
 * 看不到"这一回合整体该干什么"（先集火拔掉这个兵营？先抢那个村？还是回防？）。
 *
 * 本机制把根节点从"具体指令"换成"战略倾向"：
 *
 *   value(倾向 P) = evaluate( 我按 P 走完这回合 → 对手按 hard 走完他这回合 )
 *
 * 倾向 P 用**现有 profile 的权重复用**表达（不打新参数），所以：
 *  - 不需要新的评估代码，也不改变评估函数本身（与 hard 用同一把尺子）；
 *  - 每个倾向的"执行"直接复用 `playOutTurn` 的贪心。
 *
 * 成本：`计划数 × (我的步数 + 对手步数)` 次候选枚举。4 × (8+8) = 64，与旧的
 * 单步 rollout（6 根候选 × 13 = 78）持平，但覆盖的是**四个不同战略方向**，
 * 而不是同一方向的六个相似走位。
 *
 * 确定性：纯函数（平局用 TIE_EPSILON 规则 + 传入的 rng），同种子必然同决策。
 */

import type { GameData } from '../game/data'
import type { Command, GameState, PlayerId } from '../game/types'
import { evaluate } from './evaluate'
import { TIE_EPSILON } from './heuristics'
import { evalWeights } from './profile'
import type { AiProfile } from './profile'
import { BudgetExceeded, endTurnIfMine, pickPlayoutCommand, playOutTurn } from './rollout'
import type { RolloutContext } from './rollout'

/** 一种战略倾向：用 profile 的既有权重表达，不需要新参数 */
export interface AiPlan {
  /** 计划名（写进单测与评估台输出，便于归因） */
  name: string
  /** 叠加在基准档案上的权重（只覆盖"倾向"相关字段） */
  patch: Partial<AiProfile>
}

/**
 * 四个倾向。取值刻意拉开两极 —— 差距太小评估就分不出"这回合该干什么"。
 * `balanced` 完全沿用基准档案（= hard 的权重），是兜底项：保证最优解不会比现状差。
 */
export const PLANS: readonly AiPlan[] = [
  {
    // 强攻：优先补刀 / 攻城，经济与守土让位
    name: 'assault',
    patch: { focusFire: 1.6, economy: 1, defend: 2, repair: 2 },
  },
  {
    // 扩张：优先占点与收入，不纠缠
    name: 'expand',
    patch: { focusFire: 0.2, economy: 10, defend: 6 },
  },
  {
    // 守土：回防 + 修整（王城/兵营被威胁时的正确解）
    name: 'defend',
    patch: { focusFire: 0.6, economy: 1, defend: 40, repair: 30 },
  },
  {
    // 均衡：完全沿用基准档案（hard 的权重）
    name: 'balanced',
    patch: {},
  },
]

/**
 * 计划执行时"我"的每步前瞻候选数。
 *
 * 第一版是 0（纯贪心），实测 30 局 50%，与 hard 打平 —— 执行器太弱会污染计划评估。
 * 取 6：与旧 rollout 的对手前瞻同档，成本可控（评估远比枚举便宜）。
 */
const PLAN_MY_LOOKAHEAD = 6

export interface PlanResult {
  cmd: Command
  /** 选中的倾向（供单测 / 评估台归因） */
  plan: string
  /** 实际枚举次数（单测据此断言 ≤ 预算） */
  generations: number
  /** 选中倾向的评估值 */
  score: number
}

/**
 * 产出 AI 的下一条指令（计划级 rollout 版）。`planSteps > 0` 才启用。
 */
export function planCommand(
  state: GameState,
  playerId: PlayerId,
  profile: AiProfile,
  data: GameData,
  random: () => number,
): PlanResult {
  const endTurn: Command = { type: 'endTurn' }
  if (state.phase !== 'PLAYING') return { cmd: endTurn, plan: 'none', generations: 0, score: 0 }

  const mySteps = Math.max(1, Math.floor(profile.planSteps))
  const foeSteps = Math.max(0, Math.floor(profile.planFoeSteps))
  const ctx: RolloutContext = {
    generations: 0,
    budget: Math.max(1, Math.floor(profile.planBudget)),
  }
  const weights = evalWeights(profile)
  const foe = state.players.find((p) => p !== playerId)

  const values: Array<{ plan: AiPlan; value: number }> = []

  try {
    for (const plan of PLANS) {
      const planProfile: AiProfile = { ...profile, ...plan.patch }
      // 1) 我按这个倾向走完回合。
      //    ⚠️ 执行质量必须与 hard 对齐：第一版用纯贪心（lookaheadK=0），30 局只有 50%（与 hard 打平）
      //    —— 计划评估的是"执行结果"，执行器比 hard 弱就等于拿弱棋手的棋局做决策依据。
      let s = playOutTurn(state, playerId, planProfile, data, mySteps, PLAN_MY_LOOKAHEAD, ctx)
      s = endTurnIfMine(s, playerId, data)
      // 2) 对手按基准档案（= hard 的权重 + 1 步前瞻）走完他的回合
      if (foe && foeSteps > 0) {
        s = playOutTurn(s, foe, profile, data, foeSteps, profile.rolloutFoeLookahead, ctx)
      }
      values.push({ plan, value: evaluate(s, playerId, data, weights) })
    }
  } catch (err) {
    if (!(err instanceof BudgetExceeded)) throw err
    // 预算耗尽：已算完的倾向之间仍可比较
  }

  if (values.length === 0) {
    const fallback = pickPlayoutCommand(state, playerId, profile, data, 0) ?? endTurn
    return { cmd: fallback, plan: 'fallback', generations: ctx.generations, score: 0 }
  }

  // 平局打破与 heuristics 同规则（TIE_EPSILON + 传入的 rng），保证"同种子同决策"
  let best = -Infinity
  for (const v of values) if (v.value > best) best = v.value
  const top = values.filter((v) => v.value >= best - TIE_EPSILON)
  const chosen = top.length > 1 ? top[Math.floor(random() * top.length)] : top[0]

  // 用**选中倾向**的权重产出这一条指令 —— 与推演时的执行方式一致
  const cmd =
    pickPlayoutCommand(state, playerId, { ...profile, ...chosen.plan.patch }, data, 0) ?? endTurn
  return { cmd, plan: chosen.plan.name, generations: ctx.generations, score: best }
}
