import fs from 'node:fs';
import path from 'node:path';

// 模拟 `sftp -b -`：逐行读命令，回显标记；-ls 输出一条长格式列表；-mkdir 可
// 触发远端错误；-ls /die 直接退出，模拟会话断开；-ls /slow 挂起用于取消。
const fakeSftp = `#!/bin/sh
printf '%s\\n' "$$" >> "$SFTP_FAKE_LOG"
while IFS= read -r line; do
  set -- $line
  case "$1" in
    '-!echo')
      if [ "$3" = '>&2' ]; then
        printf '%s\\n' "$2" >&2
      else
        printf '%s\\n' "$2"
      fi
      ;;
    '-ls')
      case "$3" in
        *missing*) printf 'Can'\\''t ls: "%s" not found\\r\\n' "$3" >&2 ;;
        *die*) exit 3 ;;
        *slow*) exec sleep 30 ;;
        *)
          printf 'sftp> %s\\n' "$line"
          printf -- '-rw-r--r--    1 1000     1001            12 Dec  2 09:41 file.bin\\n'
          ;;
      esac
      ;;
    '-get')
      printf 'data' > "$3"
      ;;
    '-mkdir')
      case "$2" in
        *denied*) printf 'Can'\\''t mkdir: Permission denied\\r\\n' >&2 ;;
      esac
      ;;
  esac
done
`;

export function fakeSftpProcess(root: string) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'sftp'), fakeSftp, { mode: 0o755 });
  const log = path.join(root, 'starts.log');
  const previousPath = process.env.PATH;
  const previousLog = process.env.SFTP_FAKE_LOG;
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.SFTP_FAKE_LOG = log;
  return {
    log,
    starts() {
      if (!fs.existsSync(log)) return [];
      return fs.readFileSync(log, 'utf8').trim().split('\n').map(Number);
    },
    restore() {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousLog === undefined) delete process.env.SFTP_FAKE_LOG;
      else process.env.SFTP_FAKE_LOG = previousLog;
    },
  };
}
