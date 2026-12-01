# Список репозиториев роя для хуков плагина (TASWM-677).
# Файл только задаёт функции: его подключают session-start.sh и swarm-watch.sh.
# Список пишет session-start из ответа тула swarm_my_repos. Stop-хук сеть не
# зовёт: на каждом ходе это лишняя задержка, а без списка репозиторий не рой.

swarm_repos_file() {
  [ -n "${HOME:-}" ] || return 1
  printf '%s' "$HOME/.config/taskless/swarm-repos"
}

# git@host:Owner/Repo.git и https://host/Owner/Repo.git → owner/repo.
# git remote get-url сохраняет хвост, как его записали: …git/ не кончается на .git,
# пока на конце слэш. Слэши снимаем до и после .git.
normalize_remote() {
  url=$1
  while :; do
    case $url in
      */) url=${url%/} ;;
      *) break ;;
    esac
  done
  url=${url%.git}
  while :; do
    case $url in
      */) url=${url%/} ;;
      *) break ;;
    esac
  done
  case $url in
    *://*)
      url=${url#*://}
      url=${url#*@}
      url=${url#*/}
      ;;
    *:*)
      url=${url#*:}
      ;;
  esac
  while :; do
    case $url in
      */) url=${url%/} ;;
      *) break ;;
    esac
  done
  printf '%s' "$url" | tr '[:upper:]' '[:lower:]'
}

origin_repo() {
  cwd=${1:-.}
  [ -n "$cwd" ] || cwd=.
  # GIT_DIR и GIT_WORK_TREE перебивают git -C: чужой git-dir молчит в репозитории
  # роя, свой — требует ленту в чужом каталоге. Для хука источник правды — cwd.
  url=$(env -u GIT_DIR -u GIT_WORK_TREE git -C "$cwd" remote get-url origin 2>/dev/null) || return 1
  normalize_remote "$url"
}

# 0 — origin есть в списке swarm_my_repos. Нет файла, origin или совпадения — 1.
origin_in_swarm() {
  repo=$(origin_repo "$1") || return 1
  [ -n "$repo" ] || return 1
  file=$(swarm_repos_file) || return 1
  [ -f "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    line=$(printf '%s' "$line" | tr -d ' \t\r' | tr '[:upper:]' '[:lower:]')
    case $line in
      ''|'#'*) continue ;;
    esac
    [ "$line" = "$repo" ] && return 0
  done < "$file"
  return 1
}

# 0 — JSON-массив в хвосте после ключа "repos" закрыт ] вне строк.
# Глубина скобок: вложенный ] не закрывает repos раньше времени.
# Нет закрывающей ] до конца тела — обрыв, прошлый файл не трогаем.
repos_array_closed() {
  printf '%s' "$1" | LC_ALL=C awk '
    BEGIN { in_str = 0; esc = 0; depth = 0; seen = 0; closed = 0 }
    {
      n = length($0)
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (in_str) {
          if (esc) { esc = 0; continue }
          if (c == "\\") { esc = 1; continue }
          if (c == "\"") in_str = 0
          continue
        }
        if (c == "\"") { in_str = 1; continue }
        if (c == "[") { depth++; seen = 1; continue }
        if (c == "]" && depth > 0) {
          depth--
          if (seen && depth == 0) { closed = 1; exit }
        }
      }
    }
    END { exit(closed ? 0 : 1) }
  '
}

# Пустой файл: рой выключен или список пуст. Нет файла и пустой файл для Stop
# одно и то же (репозиторий не рой), пустой файл ещё и затирает протухший список.
clear_swarm_repos_file() {
  file=$(swarm_repos_file) || return 1
  mkdir -p "$(dirname "$file")" || return 1
  tmp=$(mktemp "${file}.XXXXXX") || return 1
  mv "$tmp" "$file"
}

# Тело tools/call swarm_my_repos → файл, по owner/repo на строке.
# Пустой файл — только текст Error: swarm_not_enabled без ключа "repos".
# Голая подстрока swarm_not_enabled в display (имя репозитория) при срезе
# тела до ключа repos кэш не обнуляет: это не отказ роя.
# Прочий isError (rate_limited, ошибка БД) старый файл оставляет, как таймаут.
# Целый массив repos, в том числе пустой [], переписывает файл.
# Обрыв сети, таймаут и недописанное тело прошлый список не затирают.
# ] внутри строки после ключа repos концом массива не считается.
save_swarm_repos_body() {
  body=$1
  file=$(swarm_repos_file) || return 1
  case $body in
    *'Error: swarm_not_enabled'*)
      case $body in
        *'"repos"'*) ;;
        *)
          clear_swarm_repos_file
          return
          ;;
      esac
      ;;
  esac
  case $body in
    *'"repos"'*) ;;
    *) return 1 ;;
  esac
  # Хвост после первого ключа. ] до него — чужой массив (content), не repos.
  # ] внутри кавычек (taskPrefix, имя) оборванный массив не закрывает.
  repos_tail=${body#*'"repos"'}
  repos_array_closed "$repos_tail" || return 1
  mkdir -p "$(dirname "$file")" || return 1
  tmp=$(mktemp "${file}.XXXXXX") || return 1
  printf '%s' "$body" | grep -o '"repoFullName"[[:space:]]*:[[:space:]]*"[^"]*"' | sed 's/.*"\([^"]*\)"$/\1/' | tr '[:upper:]' '[:lower:]' | sort -u > "$tmp" || {
    rm -f "$tmp"
    return 1
  }
  mv "$tmp" "$file"
}
