import { BookMarked, MessagesSquare, ListTodo } from "lucide-react";

export const learning = {
  notes: { label: "我的笔记", search: "笔记和高光", icon: BookMarked, panel: "anchor", empty: "在原文里添加高光或注释，就能在这里按文档回顾。" },
  chats: { label: "AI 对话", search: "提问和回答", icon: MessagesSquare, panel: "chat", empty: "向阅读助手提问后，可以从这里继续对话。" },
  todos: { label: "我的待办", search: "待办和摘录", icon: ListTodo, panel: "todo", empty: "在阅读器中添加待办，在这里查看要跟进的问题。" },
};
