#!/bin/sh
# Stop-хук роя (TASWM-592, TASWM-677, TASWM-742).
#
# Claude Code (в окружении хука CLAUDECODE=1, это не ZCode) в репозитории роя
# сторожит ленту, а не swarm_wait_event: Monitor на адресе orchestrator-feed
# взведён и не истёк — молчим. Нет или истёк — одна строка. Дрон роя
# (TASKLESS_SWARM_DRONE / SWARM_TASK_SLUG) оркестратором не является.
# Клиента без Monitor (Codex, ZCode) между ходами не будит никто: пока сессия ведёт
# рой, хук возвращает её в swarm_wait_event, но не больше трёх раз подряд.
#
# Выход: строгий JSON (ZCode сырой stdout молча выбрасывает — см. session-start.sh).
# Fail-open: нет jq/файла/списка репозиториев — молчим, работа агента важнее напоминания.

# TAS-1117: TASKLESS_PLUGIN_HOOKS=off — все хуки плагина молчат, скиллы и MCP остаются.
[ "${TASKLESS_PLUGIN_HOOKS:-}" = "off" ] && exit 0

# Дрон сидит в репозитории роя, но надзор ведёт оркестратор, не он. Проверка общая:
# дрон на Codex идёт веткой без Monitor и тоже не должен ждать событий роя.
if [ -n "${TASKLESS_SWARM_DRONE:-}" ] || [ -n "${SWARM_TASK_SLUG:-}" ]; then
  exit 0
fi

# Нет соседнего swarm-repo.sh — молчим: без него dash выходит с кодом 2, а для
# Stop это блокировка ещё до проверки stop_hook_active (цикл).
repo_lib="$(dirname "$0")/swarm-repo.sh"
[ -f "$repo_lib" ] || exit 0
. "$repo_lib"

input=$(cat)

stop_active=$(printf '%s' "$input" | jq -r '.stop_hook_active // false' 2>/dev/null)

t=$(printf '%s' "$input" | jq -r '.transcript_path // empty' 2>/dev/null)
# ZCode может не передавать transcript_path: его собственный след сессии — файл обмена
# rollout по CLAUDE_SESSION_ID из env хука (шаблонная переменная ZCode). Claude Code
# ходит первой дорогой, ZCode — фолбэком, обе пишут tool_use как "name":"<тул>".
if [ -z "$t" ] || [ ! -f "$t" ]; then
  sid=${CLAUDE_SESSION_ID:-}
  [ -n "$sid" ] || exit 0
  t="$HOME/.zcode/cli/rollout/model-io-sess-$sid.jsonl"
  [ -f "$t" ] || exit 0
fi

json_str() {
  printf '%s' "$1" | tr '\n\r\t' '   ' | sed "s/\\\\/ /g; s/\"/'/g; s/^/\"/; s/\$/\"/"
}

# Claude Code ставит CLAUDECODE=1 в хук. ZCode ходит через ~/.zcode и Monitor не имеет.
# Codex, запущенный из терминала Claude Code, наследует CLAUDECODE: узнаём его по rollout-*.jsonl.
client_has_monitor() {
  [ "${CLAUDECODE:-}" = "1" ] || return 1
  case $t in
    */.zcode/*|*/rollout-*.jsonl) return 1 ;;
  esac
  return 0
}

# Секунды из ISO-8601. GNU date, затем BSD. Не разобрали — пусто.
epoch_of() {
  ts=$1
  epoch=$(date -d "$ts" +%s 2>/dev/null) && [ -n "$epoch" ] && { printf '%s' "$epoch"; return 0; }
  bare=$ts
  bare=${bare%%Z}
  bare=${bare%%+*}
  bare=${bare%%.*}
  epoch=$(date -u -j -f "%Y-%m-%dT%H:%M:%S" "$bare" +%s 2>/dev/null) || return 1
  [ -n "$epoch" ] || return 1
  printf '%s' "$epoch"
}

# 0 — последний Monitor ленты упал: следом tool_result с is_error.
# Чужой tool_use_id не наш. Результат без id относим к этому вызову —
# так выглядит короткий tool_result. Успех или тишина — вызов не упал,
# дальше решают часы. Перевзвод смотрит только хвост после последнего вызова.
monitor_call_failed() {
  num=$1
  line=$2
  tool_id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)","name":"Monitor".*/\1/p' | head -n 1)
  if [ -z "$tool_id" ]; then
    tool_id=$(printf '%s' "$line" | sed -n 's/.*"name":"Monitor","id":"\([^"]*\)".*/\1/p' | head -n 1)
  fi
  start=$((num + 1))
  # Второй проход — только хвост после вызова: tail режет по строкам сам, NUL
  # снимаем уже на хвосте. Номер строки с первого прохода (NUL не двигает \n).
  failed=$(tail -n +"$start" "$t" | tr -d '\000' | LC_ALL=C awk -v id="$tool_id" '
    function has_err(s) {
      return index(s, "\"is_error\":true") || index(s, "\"is_error\": true")
    }
    function segment(line, at, klen,   start, last, pos, i, after, j, end) {
      # Объект этого tool_result: от своего "type":"tool_result" до следующего.
      start = 1
      last = 0
      pos = 1
      while (pos <= at) {
        i = index(substr(line, pos, at - pos + 1), "\"type\":\"tool_result\"")
        if (i == 0) break
        last = pos + i - 1
        pos = pos + i
      }
      if (last > 0) start = last
      after = substr(line, at + klen)
      j = index(after, "\"type\":\"tool_result\"")
      if (j > 0) end = at + klen + j - 1
      else end = length(line) + 1
      return substr(line, start, end - start)
    }
    index($0, "\"type\":\"tool_result\"") {
      if (id == "") {
        if (index($0, "\"tool_use_id\"")) next
        if (has_err($0)) { print "fail"; exit }
        exit
      }
      k = "\"tool_use_id\":\"" id "\""
      at = index($0, k)
      if (at == 0) {
        k = "\"tool_use_id\": \"" id "\""
        at = index($0, k)
      }
      if (at == 0) {
        if (index($0, "\"tool_use_id\"")) next
        if (has_err($0)) { print "fail"; exit }
        exit
      }
      if (has_err(segment($0, at, length(k)))) { print "fail"; exit }
      exit
    }
  ')
  [ "$failed" = "fail" ]
}

# 0 — в транскрипте есть Monitor ленты и его timeout_ms ещё не вышел.
# Берём последний вызов: перевзвод затирает истёкший. Часы не прочитались —
# считаем живым (fail-open), иначе хук кричал бы каждый ход на чужом date.
# NUL вырезаем до переменной. dash 0.5.12 сам выкидывает нуль и склеивает хвост,
# timestamp остаётся. dash, который режет $(...) на нуле, теряет поле после дыры,
# и ветка «часов нет — живой» прячет истёкший монитор. grep -a: тот же нуль
# иначе делает файл «binary», и живой вызов не виден.
tape_monitor_live() {
  # grep -a по самому файлу (NUL не мешает -a и не двигает номера строк), tr — только
  # по найденной строке: на транскрипте в десятки МБ проход tr по всему файлу стоил секунды.
  match=$(grep -an '"type":"tool_use"' "$t" 2>/dev/null | grep -a '"name":"Monitor"' | grep -a 'orchestrator-feed' | tail -n 1 | tr -d '\000') || true
  if [ -z "$match" ]; then
    return 1
  fi
  num=${match%%:*}
  line=${match#*:}
  case $num in
    ''|*[!0-9]*) return 1 ;;
  esac
  if monitor_call_failed "$num" "$line"; then
    return 1
  fi
  timeout_ms=$(printf '%s' "$line" | sed -n 's/.*"timeout_ms"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p')
  [ -n "$timeout_ms" ] || timeout_ms=1800000
  ts=$(printf '%s' "$line" | sed -n 's/.*"timestamp"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  [ -n "$ts" ] || return 0
  epoch=$(epoch_of "$ts") || return 0
  now=$(date +%s)
  elapsed=$(( (now - epoch) * 1000 ))
  [ "$elapsed" -lt "$timeout_ms" ]
}

if client_has_monitor; then
  # Повторный вызов после нашего же block — не зацикливаемся.
  [ "$stop_active" = "true" ] && exit 0
  cwd=$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null)
  origin_in_swarm "$cwd" || exit 0
  tape_monitor_live && exit 0
  printf '{"decision":"block","reason":%s}\n' \
    "$(json_str "orchestrator feed not armed: swarm_watch → Monitor")"
  exit 0
fi

# ── Клиент без Monitor (TASWM-742) ──────────────────────────────────────────
command -v jq >/dev/null 2>&1 || exit 0

# Номера строк последних вызовов: любой тул роя, тул надзора, swarm_wait_event. 0 — не было.
# Ищем ВЫЗОВ, а не упоминание: оркестратор пишет про swarm_wait_event постоянно, а в
# тексте кавычки экранированы и под шаблон не подходят. Формы записи:
#   Claude/ZCode, function_call Codex — "name":"<сервер>swarm_wait_event";
#   завершённый вызов Codex (McpToolCall, mcp_tool_call_end) — "server":"…","tool":"swarm_wait_event".
#   В code mode имя вызова спрятано в тексте скрипта exec, и остаётся только вторая форма.
# tool_search_output Codex несёт описания тулов с теми же "name", это не вызовы.
last_calls() {
  LC_ALL=C grep -anE '"(name|tool)":"[^"]*swarm_(wait_event|attention|list_runs|run_upsert|host_command|answer)"' "$t" 2>/dev/null |
    tr -d '\000' | LC_ALL=C awk '
      index($0, "\"type\":\"tool_search_output\"") { next }
      {
        head = "\"name\":\"[^\"]*swarm_"
        if (index($0, "\"type\":\"McpToolCall\"") || index($0, "\"type\":\"mcp_tool_call_end\""))
          head = "\"server\":\"[^\"]*\",\"tool\":\"swarm_"
        n = substr($0, 1, index($0, ":") - 1) + 0
        if ($0 ~ (head "(wait_event|attention|list_runs|run_upsert|host_command|answer)\"")) any = n
        if ($0 ~ (head "(wait_event|run_upsert|host_command|answer)\"")) led = n
        if ($0 ~ (head "wait_event\"")) wait = n
      }
      END { print any + 0, led + 0, wait + 0 }
    '
}

# Состояние сессии — одна строка «base count seen» в домашнем каталоге, не в репозитории:
#   base  — вызовы до этой строки транскрипта уже отпущены, о них не напоминаем;
#   count — сколько раз подряд напомнили;
#   seen  — последний swarm_wait_event на момент напоминания.
state_dir="${HOME:-/nonexistent}/.config/taskless/swarm-watch"
state_file="$state_dir/$(printf '%s' "$t" | cksum | tr ' ' '-')"

save_state() {
  if [ ! -f "$state_file" ]; then
    mkdir -p "$state_dir" 2>/dev/null || return 1
    # Следы сессий старше недели никому не нужны.
    find "$state_dir" -type f -mtime +7 -exec rm -f {} + 2>/dev/null
  fi
  (printf '%s %s %s\n' "$1" "$2" "$3" > "$state_file") 2>/dev/null
}

base=0 count=0 seen=0
if [ -r "$state_file" ]; then
  read -r base count seen < "$state_file" || :
  case "$base$count$seen" in
    ''|*[!0-9]*) base=0 count=0 seen=0 ;;
  esac
  base=${base:-0} count=${count:-0} seen=${seen:-0}
fi

set -- $(last_calls)
any=${1:-0} led=${2:-0} wait=${3:-0}

# Сессия роя не касалась, либо её уже отпустили и новых вызовов с тех пор не было.
[ "$any" -gt "$base" ] || exit 0

# Честный выход — точная фраза в последнем ответе: её видит и человек. Клиент, который
# last_assistant_message не передаёт (blind), сказать её не может — ему одно напоминание.
exit_word=$(printf '%s' "$input" | jq -r '
  if has("last_assistant_message") | not then "blind"
  elif (.last_assistant_message // "" | tostring | test("swarm supervision stopped|надзор за роем остановлен"; "i")) then "released"
  else "open" end' 2>/dev/null)
if [ "$exit_word" = "released" ]; then
  save_state "$any" 0 0
  exit 0
fi

# Кто ждал событий, снаряжал прогоны или отвечал дронам — ведёт рой. Кто только
# посмотрел список, слышит напоминание один раз.
limit=1
[ "$led" -gt "$base" ] && [ "$exit_word" = "open" ] && limit=3

# Новый swarm_wait_event после напоминания — надзор идёт, счёт заново.
[ "$wait" -gt "$seen" ] && count=0

if [ "$count" -ge "$limit" ]; then
  save_state "$any" 0 0
  exit 0
fi
count=$((count + 1))
# Счёт не записался — держим сессию по-старому: одно напоминание за ход.
save_state "$base" "$count" "$wait" || [ "$stop_active" != "true" ] || exit 0

printf '{"decision":"block","reason":%s}\n' \
  "$(json_str "Swarm supervision, reminder $count of $limit: nothing wakes you between turns, so if this turn ends the drones wait for the human. While runs are live, do not end it: swarm_wait_event with the last cursor, handle events (drone questions — swarm_answer, failed drones — log and wake), then wait again. Way out: the queue is empty (check swarm_attention), the human asked you to stop, or you only looked at the swarm. Then tell the human why and include this exact phrase in your reply: swarm supervision stopped (in Russian: надзор за роем остановлен).")"
