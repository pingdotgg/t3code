import type { CrystalChecklist, CrystalType } from "@t3tools/contracts/pipelineKnowledge";

export const CHECKLIST_SPECS = {
  entity: ["identity", "time", "participants", "source", "status"],
  concept: ["definition", "includes", "excludes", "examples", "source"],
  claim: ["statement", "scope", "supporting", "opposing", "status"],
  process: ["trigger", "inputs", "steps", "outputs", "failure_handling", "permissions"],
  rule: ["subjects", "conditions", "forbidden_allowed", "exceptions", "stop_conditions"],
  project: ["goal", "scope", "deliverables", "version", "source", "rights_status"],
} as const satisfies Record<CrystalType, readonly string[]>;

export const FIELD_HINTS: Readonly<Record<(typeof CHECKLIST_SPECS)[CrystalType][number], string>> =
  {
    identity: "身份：它是谁或是什么：名称与识别特征",
    time: "时间：发生或存在的时间、时间段；材料没写明时，用材料前面括号里的记录时间",
    participants: "参与者：涉及的人、组织或角色",
    source: "来源：这些信息出自哪里（哪段对话、笔记、文档或哪个人）",
    status: "状态：当前状态或进展（进行中、已完成、待验证等）",
    definition: "定义：一句话说明它是什么",
    includes: "包含范围：属于它的情况、组成部分或典型范围",
    excludes: "排除边界：不属于它的情况、容易混淆但不算它的东西",
    examples: "实例：材料中明确出现的具体例子、代码调用、键值示例或实际场景",
    statement: "主张：要表达的核心论点",
    scope: "范围：适用或涵盖的范围",
    supporting: "支持材料：支持它的证据或理由",
    opposing: "反向材料：反对、质疑或限制它的证据",
    trigger: "触发：什么时候、什么条件下开始",
    inputs: "输入：需要的信息、材料或资源",
    steps: "步骤：按顺序的操作步骤",
    outputs: "输出：产出的结果",
    failure_handling: "失败处理：出错或失败时怎么办",
    permissions: "权限：需要的权限，谁可以执行",
    subjects: "适用对象：约束的人、事或场景",
    conditions: "生效条件：什么时候生效",
    forbidden_allowed: "禁止与允许：禁止什么、允许什么",
    exceptions: "例外：不适用的情况",
    stop_conditions: "停止条件：何时失效或停止",
    goal: "目标：想达成什么",
    deliverables: "交付物：产出的具体成果",
    version: "版本：版本号或阶段",
    rights_status: "权利状态：版权、授权或归属情况",
  };

export function validateChecklist(type: CrystalType | null, checklist: CrystalChecklist) {
  if (!type) return { ready: false, missing: ["type"], conflicted: [] };
  const missing = CHECKLIST_SPECS[type].filter((field) => {
    const entry = checklist[field];
    return !entry?.value.trim() || !entry.sources.some((source) => source.trim());
  });
  const conflicted = Object.keys(checklist).filter((field) => checklist[field]?.conflict === true);
  return { ready: missing.length === 0 && conflicted.length === 0, missing, conflicted };
}

export function crystalBody(crystal: {
  readonly type: CrystalType | null;
  readonly checklist: CrystalChecklist;
}) {
  if (!crystal.type) return "";
  return CHECKLIST_SPECS[crystal.type]
    .flatMap((field) => {
      const entry = crystal.checklist[field];
      return entry?.value.trim() ? [`${field}: ${entry.value}`] : [];
    })
    .join("\n\n");
}
