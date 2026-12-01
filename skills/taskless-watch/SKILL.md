---
name: taskless-watch
description: Swarm orchestrator feed. Use in a swarm repo when arming Monitor on the wsUrl from swarm_watch, and when notified that the monitor expired. Not for an ordinary task outside supervision, or in a repo not listed in swarm_my_repos.
---

Правила проекта главнее этого набора: где его CLAUDE.md, AGENTS.md или собственные skills расходятся с текстом ниже, следуй проекту.

# Лента оркестратора

В репозитории роя (`git remote get-url origin` есть в `swarm_my_repos`) дело роя будит тебя лентой. `swarm_wait_event` ждёт только внутри хода: ответил человеку — надзор встал.

1. Позови `swarm_watch` и взведи Monitor на `wsUrl` из ответа. Готовый вызов лежит в поле `monitor`.
2. Монитор живёт до 30 минут. Уведомление об истечении — перевзведи Monitor тем же адресом `wsUrl`. Адрес протух (лента отвергла токен, обычно через сутки) — новый `swarm_watch`, затем снова Monitor на новый `wsUrl`.
3. Клиент без Monitor (Codex и другие) ленту так не взводит. Запасной путь: `swarm_wait_event` с курсором из прошлого ответа, и ход на этом не заканчивай.
