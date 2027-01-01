#!/bin/sh
# 容器启动前的最小化准备：仅确保数据目录存在。
#
# 方案变更说明：
#   早期版本以 root 启动 + gosu 降权到 nextjs，目的是修正挂载卷的 ownership。
#   改为直接以 nextjs 用户启动（见 Dockerfile USER nextjs）后，本脚本不再需要
#   chown，也不再 exec gosu。这样可以彻底消除容器内 root 攻击面。
#
#   代价：宿主机挂载的 volume 必须由对齐 UID 1001:1001 的用户拥有。
#   docker-compose.yml 可通过 `user: "1001:1001"` 指定，也可在 named volume 模式下
#   由 Docker 自动以镜像内 USER 创建（默认对齐）。
#
# 这里仍保留 mkdir 是为了应对 named volume 首次挂载为空的情况。
set -e

if [ "${NODE_ENV:-}" = "production" ]; then
  allow_unauth="$(printf '%s' "${ALLOW_UNAUTHENTICATED_PRODUCTION:-}" | tr '[:upper:]' '[:lower:]')"
  case "${ACCESS_PASSWORD:-}" in
    "")
      if [ "$allow_unauth" != "1" ] && [ "$allow_unauth" != "true" ]; then
        echo "LumiMuse startup refused: production Docker requires a real ACCESS_PASSWORD (not empty or a placeholder), or set ALLOW_UNAUTHENTICATED_PRODUCTION=1 explicitly." >&2
        exit 1
      fi
      echo "LumiMuse WARNING: ALLOW_UNAUTHENTICATED_PRODUCTION is enabled; starting without ACCESS_PASSWORD." >&2
      ;;
    "your_password_here"|"changeme"|"change_me"|"password")
      echo "LumiMuse startup refused: production Docker requires a real ACCESS_PASSWORD (not empty or a placeholder)." >&2
      exit 1
      ;;
  esac
fi

if [ -n "${AUTH_SECRET:-}" ]; then
  normalized_auth_secret="$(printf '%s' "$AUTH_SECRET" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  case "$normalized_auth_secret" in
    ""|"your_secret_here"|"your_auth_secret_here"|"your-secret-here"|"your-auth-secret-here"|"changeme"|"change_me"|"change-me"|"secret"|"auth_secret"|"password"|"your_password_here"|"replace_me"|"replace-me"|"placeholder")
      echo "LumiMuse startup refused: AUTH_SECRET cannot be empty or a placeholder value." >&2
      exit 1
      ;;
  esac
fi

mkdir -p /app/data /app/public/generated /app/public/avatars /app/public/attachments

if [ ! -w /app/data ]; then
  echo "LumiMuse startup refused: /app/data is not writable by UID $(id -u). Fix directory ownership (e.g. chown -R 1001:1001 data)." >&2
  exit 1
fi

exec "$@"
