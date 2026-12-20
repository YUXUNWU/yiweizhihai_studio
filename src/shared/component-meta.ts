import type { ComponentName } from "./types";

/**
 * 组件能力矩阵 = 六维质量标准的硬校验依据。
 * visual: 自带 SVG/图形；text: 带文字释义；animated: 状态切换有过渡；
 * analogy: 形象化类比；interactions: 至少 2 类交互；script: 有讲稿锚点。
 */
export interface ComponentMeta {
  name: ComponentName;
  label: string;
  visual: string;
  text: boolean;
  animated: boolean;
  analogy: boolean;
  interactions: string[];
  needsSources: boolean;
}

export const COMPONENT_META: Record<ComponentName, ComponentMeta> = {
  "cover-card": {
    name: "cover-card", label: "封面卡", visual: "渐变图形 + 大标题 + 要点角标",
    text: true, animated: true, analogy: true,
    interactions: ["翻面", "要点展开"], needsSources: false
  },
  "qa-card": {
    name: "qa-card", label: "问答卡", visual: "问句气泡 + 论据树",
    text: true, animated: true, analogy: true,
    interactions: ["展开论据", "切换反例"], needsSources: true
  },
  "narrative-block": {
    name: "narrative-block", label: "叙事块", visual: "导语插图 + 递进时间轴",
    text: true, animated: true, analogy: true,
    interactions: ["滚动推进", "展开注脚"], needsSources: true
  },
  "readme-block": {
    name: "readme-block", label: "README 块", visual: "Badge 头 + TOC 锚点 + 代码块",
    text: true, animated: true, analogy: false,
    interactions: ["锚点跳转", "代码折叠"], needsSources: true
  },
  "concept-graph": {
    name: "concept-graph", label: "概念图谱", visual: "SVG 节点连线图",
    text: true, animated: true, analogy: true,
    interactions: ["点节点展开释义", "按组高亮", "缩放"], needsSources: true
  },
  "topology": {
    name: "topology", label: "拓扑图", visual: "SVG 分区/副本/消费者拓扑",
    text: true, animated: true, analogy: true,
    interactions: ["点节点查看状态", "拖参数实时重绘", "切换视图"], needsSources: true
  },
  "parameter-panel": {
    name: "parameter-panel", label: "参数面板", visual: "滑块 + 联动图形",
    text: true, animated: true, analogy: true,
    interactions: ["拖滑块", "重置对比"], needsSources: true
  },
  "state-machine": {
    name: "state-machine", label: "状态机", visual: "SVG 状态圆 + 转移弧线",
    text: true, animated: true, analogy: true,
    interactions: ["触发事件动画", "回退上一步"], needsSources: true
  },
  "timeline": {
    name: "timeline", label: "时间线", visual: "SVG 轴 + 事件节点",
    text: true, animated: true, analogy: false,
    interactions: ["逐帧播放", "点事件跳转"], needsSources: true
  },
  "compare-matrix": {
    name: "compare-matrix", label: "对比矩阵", visual: "矩阵表 + 高亮条",
    text: true, animated: true, analogy: true,
    interactions: ["切换方案列", "展开单元格释义"], needsSources: true
  },
  "step-demo": {
    name: "step-demo", label: "分步演示器", visual: "步骤条 + 代码高亮框",
    text: true, animated: true, analogy: false,
    interactions: ["上一步/下一步", "自动播放", "代码行高亮"], needsSources: true
  }
};

export const ALL_COMPONENTS = Object.keys(COMPONENT_META) as ComponentName[];
