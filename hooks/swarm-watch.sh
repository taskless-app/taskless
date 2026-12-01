#!/bin/sh
# Stop-хук роя (TASWM-592, TASWM-677).
#
# Claude Code (в окружении хука CLAUDECODE=1, это не ZCode) в репозитории роя
# сторожит ленту, а не swarm_wait_event: Monitor на адресе orchestrator-feed
# взведён и не истёк — молчим. Нет или истёк — одна строка. Дрон роя
# (TASKLESS_SWARM_DRONE / SWARM_TASK_SLUG) оркестратором не является.
# Клиент без Monitor (Codex и другие) — прежняя проверка swarm_wait_event.
#
# Выход: строгий JSON (ZCode сырой stdout молча выбрасывает — см. session-start.sh).
# Fail-open: нет jq/файла/списка репозиториев — молчим, работа агента важнее напоминания.

# TAS-1117: TASKLESS_PLUGIN_HOOKS=off — все хуки плагина молчат, скиллы и MCP остаются.
[ "${TASKLESS_PLUGIN_HOOKS:-}" = "off" ] && exit 0

# Нет соседнего swarm-repo.sh — молчим: без него dash выходит с кодом 2, а для
# Stop это блокировка ещё до проверки stop_hook_active (цикл).
repo_lib="$(dirname "$0")/swarm-repo.sh"
[ -f "$repo_lib" ] || exit 0
. "$repo_lib"

input=$(cat)

# Повторный вызов после нашего же block — не зацикливаемся.
[ "$(printf '%s' "$input" | jq -r '.stop_hook_active // false' 2>/dev/null)" = "true" ] && exit 0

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
client_has_monitor() {
  [ "${CLAUDECODE:-}" = "1" ] || return 1
  case $t in
    */.zcode/*) return 1 ;;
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
  # Дрон сидит в репозитории роя, но ленту взводит оркестратор, не он.
  [ -n "${TASKLESS_SWARM_DRONE:-}" ] || [ -n "${SWARM_TASK_SLUG:-}" ] && exit 0
  cwd=$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null)
  origin_in_swarm "$cwd" || exit 0
  tape_monitor_live && exit 0
  printf '{"decision":"block","reason":%s}\n' \
    "$(json_str "orchestrator feed not armed: swarm_watch → Monitor")"
  exit 0
fi

# Клиент без Monitor. Ищем ВЫЗОВ тула, а не упоминание в тексте (runbook §4:
# оркестратор пишет про swarm_wait_event постоянно, голый grep по имени давал
# бы ложные срабатывания). Сигнатура "name":"<сервер>swarm_wait_event" живёт
# только в блоках tool_use. Формат-агностично, без jq-схем.

# 1) Этот ход уже звал swarm_wait_event? Окно грубое (250 строк) — точная граница хода
#    дважды давала ложную тревогу (runbook §4): транскрипт растёт под хуком.
tail -n 250 "$t" 2>/dev/null | grep -q '"name":"[^"]*swarm_wait_event"' && exit 0

# 2) Сессия вообще про рой? Широкое окно (2000 строк) ищет ЛЮБОЙ swarm-тур:
#    нет их — человек просто работает с трекером, напоминать не о чем.
tail -n 2000 "$t" 2>/dev/null | grep -qE '"name":"[^"]*swarm_(wait_event|attention|list_runs|run_upsert|host_command)"' || exit 0

printf '{"decision":"block","reason":%s}\n' \
  "$(json_str "This session works with the swarm, but this turn had no swarm_wait_event — supervision stops until the human's next message. Continue the loop: swarm_wait_event with the cursor, handle events (drone questions — swarm_answer, failed drones — log and wake), then wait again. If there is truly nothing to watch, say so explicitly in your reply instead of silently ending the turn.")"
