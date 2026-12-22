# 从下单到发货

> [!TIP]
> 点击「源码」可以查看和复制图表的定义。

## 订单状态

```{dot}
digraph order {
  rankdir=LR
  node [shape=box,style="rounded,filled",color="#14645e",fillcolor="#e5f1ed",fontname="sans-serif"]
  "已下单" -> "待发货" -> "已签收"
}
```

## 库存核对

~~~puml
@startuml
客户 -> 商店 : 下单
商店 -> 仓库 : 检查库存
仓库 --> 商店 : 库存充足
商店 --> 客户 : 确认
@enduml
~~~

## 每日发货

```vega-lite
{
  "data": {"values":[{"day":"周一","orders":12},{"day":"周二","orders":21},{"day":"周三","orders":18}]},
  "mark": {"type":"bar","color":"#197568","cornerRadiusTopLeft":4,"cornerRadiusTopRight":4},
  "width":260, "height":130,
  "encoding":{
    "x":{"field":"day","type":"ordinal","title":null,"sort":null,"axis":{"labelAngle":0}},
    "y":{"field":"orders","type":"quantitative","title":"订单数"}
  }
}
```

```csv
日期,产品,数量
周一,"桌布, 蓝色",12
周二,餐巾,21
```

```tsv
渠道	数量
线上	42
```

```flow
st=>start: 开始
op=>operation: 签收
e=>end: 完成
st->op->e
```

```sequence
Title: Delivery
Alice->Bob: Ready?
Bob-->Alice: Yes
```

```vega
{"width":180,"height":60,"marks":[{"type":"rect","encode":{"enter":{"x":{"value":15},"y":{"value":10},"width":{"value":100},"height":{"value":35},"fill":{"value":"teal"}}}}]}
```

```svg
<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><circle cx="40" cy="30" r="22" fill="#14645e"/></svg>
```

| 仓库 | 数量 |
| :--- | ---: |
| 华南 | 30 |

> [!WARNING]
> 退货不计入发货数。

按 <kbd>Ctrl</kbd> + <kbd>S</kbd> 保存。<mark>先检查数量。</mark>

<details>
<summary>配送说明</summary>

仓库将在 **两天内** 发货。

</details>

公式 $E=mc^2$ 后面的内容可以划选。示例 `$x^2$`，价格 $5 和 $10。

这条规则有补充说明[^memo]。

[^memo]: 仅适用于境内订单。

请<mark>勿</mark>删除。

成本$5，与$x$有关。转义后保留原文 \$x\$。

<details open><summary>已展开</summary>内容可见。</details>
