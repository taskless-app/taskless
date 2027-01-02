#!/bin/sh
# Личная память на каждое сообщение: sh memory.sh <подкоманда tl/memory.mjs>.
# Пока человек не включил её на этом компьютере (tl memory on), node не запускаем.
# Дрон роя и сам разбор (TASKLESS_MEMORY_WORK) память человека не трогают.

# Новый Less сам приносит память к каждому сообщению (TASKLESS_LESS_RECALL):
# хук hook-prompt молчит, чтобы она не пришла дважды. Остальные хуки не выключаем.
if [ "$1" = "hook-prompt" ] && [ -n "${TASKLESS_LESS_RECALL:-}" ]; then exit 0; fi
[ "${TASKLESS_PLUGIN_HOOKS:-}" = "off" ] && exit 0
[ -z "${TASKLESS_SWARM_DRONE:-}${SWARM_TASK_SLUG:-}${TASKLESS_MEMORY_WORK:-}" ] || exit 0
[ -n "${HOME:-}" ] && [ -f "$HOME/.config/taskless/memory/on.json" ] || exit 0
command -v node >/dev/null 2>&1 || exit 0
node "$(dirname "$0")/../tl/memory.mjs" "$1" 2>/dev/null
exit 0
