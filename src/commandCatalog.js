const groups = {
  常用: [
    ['pwd', '显示当前目录'],
    ['ls -la', '列出全部文件'],
    ['ls -lh', '人性化显示文件大小'],
    ['cd ..', '返回上一级目录'],
    ['cd ~', '返回用户主目录'],
    ['clear', '清空终端屏幕'],
    ['history', '查看命令历史'],
    ['whoami', '显示当前用户'],
    ['id', '显示用户与组信息'],
    ['date', '显示系统时间'],
    ['uname -a', '显示内核信息'],
    ['uptime', '显示运行时间与负载'],
    ['env', '查看环境变量'],
    ['printenv PATH', '查看 PATH 环境变量'],
    ['echo', '输出文本或变量'],
    ['echo $SHELL', '显示当前 Shell'],
  ],
  文件: [
    ['find . -maxdepth 2 -type f', '查找两层内的文件'],
    ['find . -name "*.log"', '按文件名查找日志'],
    ['grep -R "keyword" .', '递归搜索文本'],
    ['tail -f app.log', '实时跟踪日志'],
    ['tail -n 100 app.log', '查看日志末尾'],
    ['head -n 50 app.log', '查看日志开头'],
    ['cat file.txt', '查看文件内容'],
    ['less file.txt', '分页查看文件'],
    ['wc -l file.txt', '统计文件行数'],
    ['mkdir -p path/to/dir', '创建多级目录'],
    ['touch file.txt', '创建空文件'],
    ['cp -a source/ destination/', '保留属性复制目录'],
    ['mv source destination', '移动或重命名'],
    ['rm -i file.txt', '删除前确认'],
    ['chmod 755 script.sh', '修改文件权限'],
    ['chown user:group file.txt', '修改文件所有者'],
    ['ln -s target link', '创建符号链接'],
    ['stat file.txt', '查看文件状态'],
    ['file archive.tar.gz', '识别文件类型'],
    ['du -sh *', '统计目录占用'],
    ['df -h', '查看磁盘空间'],
    ['rsync -avh source/ destination/', '增量同步目录'],
    ['scp file user@host:/path', '通过 SSH 复制文件'],
    ['sftp user@host', '打开 SFTP 会话'],
    ['tar -czf archive.tar.gz folder/', '打包并压缩目录'],
    ['tar -xzf archive.tar.gz', '解压 tar.gz'],
    ['zip -r archive.zip folder/', '创建 ZIP 压缩包'],
    ['unzip archive.zip', '解压 ZIP 压缩包'],
  ],
  进程: [
    ['ps aux --sort=-%cpu', '按 CPU 排序进程'],
    ['ps -ef', '查看完整进程列表'],
    ['top', '实时查看进程'],
    ['htop', '交互式进程监控'],
    ['kill PID', '结束指定进程'],
    ['kill -9 PID', '强制结束指定进程'],
    ['pkill -f "process"', '按名称结束进程'],
    ['pgrep -af "process"', '按名称查找进程'],
    ['free -h', '查看内存与交换分区'],
    ['vmstat 1', '每秒查看虚拟内存'],
    ['iostat -xz 1', '每秒查看磁盘 IO'],
    ['lsof -i :8080', '查看端口占用'],
    ['fuser -v 8080/tcp', '查看端口对应进程'],
  ],
  网络: [
    ['ip addr', '查看网络接口地址'],
    ['ip route', '查看路由表'],
    ['ss -tunp', '查看 TCP/UDP 连接'],
    ['netstat -tunp', '查看 TCP/UDP 连接'],
    ['ping -c 4 example.com', '测试网络连通性'],
    ['curl -I https://example.com', '查看 HTTP 响应头'],
    ['curl -L -o file url', '下载网络文件'],
    ['wget url', '下载网络文件'],
    ['dig example.com', '查询 DNS 记录'],
    ['nslookup example.com', '查询 DNS 记录'],
    ['traceroute example.com', '跟踪路由路径'],
    ['nc -vz host 443', '测试远端端口'],
    ['hostname -I', '查看本机 IP 地址'],
  ],
  Docker: [
    ['docker ps', '查看运行中的容器'],
    ['docker ps -a', '查看全部容器'],
    ['docker images', '查看本地镜像'],
    ['docker pull image:tag', '拉取镜像'],
    ['docker build -t image:tag .', '构建镜像'],
    ['docker run -it --rm image:tag', '临时运行交互容器'],
    ['docker run -d --name container image:tag', '后台运行容器'],
    ['docker exec -it container /bin/bash', '进入运行中的容器'],
    ['docker logs -f container', '实时查看容器日志'],
    ['docker start container', '启动容器'],
    ['docker stop container', '停止容器'],
    ['docker restart container', '重启容器'],
    ['docker rm container', '删除容器'],
    ['docker rmi image:tag', '删除镜像'],
    ['docker inspect container', '查看容器详情'],
    ['docker stats', '查看容器资源占用'],
    ['docker system df', '查看 Docker 磁盘占用'],
    ['docker system prune -af', '清理未使用资源'],
    ['docker volume ls', '查看数据卷'],
    ['docker network ls', '查看 Docker 网络'],
    ['docker compose ps', '查看 Compose 服务'],
    ['docker compose up -d', '后台启动 Compose 服务'],
    ['docker compose down', '停止并删除 Compose 服务'],
    ['docker compose logs -f', '实时查看 Compose 日志'],
    ['docker compose restart', '重启 Compose 服务'],
    ['docker compose build', '构建 Compose 服务镜像'],
    ['docker compose pull', '拉取 Compose 服务镜像'],
    ['docker-compose up -d', '兼容旧版 Compose 启动'],
    ['docker-compose down', '兼容旧版 Compose 停止'],
    ['docker-compose logs -f', '兼容旧版 Compose 日志'],
  ],
  Git: [
    ['git status', '查看工作区状态'],
    ['git add .', '暂存全部修改'],
    ['git commit -m "message"', '提交暂存修改'],
    ['git push', '推送当前分支'],
    ['git pull --ff-only', '快进拉取远端分支'],
    ['git fetch --all --prune', '获取并清理远端引用'],
    ['git branch -a', '查看全部分支'],
    ['git checkout -b feature/name', '创建并切换分支'],
    ['git switch -c feature/name', '创建并切换分支'],
    ['git switch main', '切换到主分支'],
    ['git log --oneline --decorate -20', '查看最近提交'],
    ['git diff', '查看未暂存修改'],
    ['git diff --staged', '查看已暂存修改'],
    ['git stash', '暂存工作区修改'],
    ['git stash pop', '恢复暂存修改'],
    ['git remote -v', '查看远端仓库'],
  ],
  Kubernetes: [
    ['kubectl get pods -A', '查看全部命名空间 Pod'],
    ['kubectl get svc -A', '查看全部服务'],
    ['kubectl get nodes', '查看集群节点'],
    ['kubectl describe pod name', '查看 Pod 详情'],
    ['kubectl logs -f pod/name', '实时查看 Pod 日志'],
    ['kubectl exec -it pod/name -- /bin/bash', '进入 Pod 容器'],
    ['kubectl apply -f manifest.yaml', '应用资源配置'],
    ['kubectl delete -f manifest.yaml', '删除资源配置'],
    ['kubectl scale deployment name --replicas=3', '调整 Deployment 副本数'],
    ['kubectl rollout restart deployment/name', '滚动重启 Deployment'],
    ['kubectl config current-context', '查看当前集群上下文'],
    ['kubectl get events --sort-by=.lastTimestamp', '查看最近集群事件'],
  ],
  Systemd: [
    ['systemctl status service', '查看服务状态'],
    ['systemctl start service', '启动服务'],
    ['systemctl stop service', '停止服务'],
    ['systemctl restart service', '重启服务'],
    ['systemctl enable --now service', '启用并启动服务'],
    ['systemctl disable --now service', '禁用并停止服务'],
    ['systemctl daemon-reload', '重新加载服务配置'],
    ['journalctl -u service -f', '实时查看服务日志'],
    ['journalctl -n 200 --no-pager', '查看最近系统日志'],
  ],
  软件包: [
    ['apt update', '更新 APT 软件源'],
    ['apt upgrade -y', '升级 APT 软件包'],
    ['apt install package', '安装 APT 软件包'],
    ['apt search keyword', '搜索 APT 软件包'],
    ['dnf install package', '安装 DNF 软件包'],
    ['dnf update', '升级 DNF 软件包'],
    ['yum install package', '安装 YUM 软件包'],
    ['brew install package', '安装 Homebrew 软件包'],
    ['pip install package', '安装 Python 软件包'],
    ['npm install', '安装 Node.js 项目依赖'],
    ['npm run dev', '运行 Node.js 开发脚本'],
  ],
  PowerShell: [
    ['Get-ChildItem -Force', '列出当前目录内容'],
    ['Get-Location', '显示当前目录'],
    ['Set-Location path', '切换目录'],
    ['Get-Process', '查看进程'],
    ['Stop-Process -Id PID', '结束进程'],
    ['Get-NetTCPConnection', '查看 TCP 连接'],
    ['Test-NetConnection host -Port 443', '测试远端端口'],
    ['Restart-Service service', '重启 Windows 服务'],
    ['Get-Service service', '查看 Windows 服务状态'],
  ],
};

export const commandCatalog = Object.entries(groups).flatMap(([category, entries]) => entries.map(([command, description]) => ({
  command,
  label: description,
  description,
  category,
})));

function subsequence(query, value) {
  let index = 0;
  for (const char of value.toLowerCase()) {
    if (char === query[index]) index += 1;
    if (index === query.length) return true;
  }
  return query.length === 0;
}

function scoreItem(item, query) {
  const command = item.command.toLowerCase();
  const label = String(item.label || '').toLowerCase();
  if (command === query) return 1000;
  if (command.startsWith(query)) return 900 - Math.min(100, command.length - query.length);
  if (label.startsWith(query)) return 820 - Math.min(100, label.length - query.length);
  if (label.includes(query)) return 700;
  if (query.split(/\s+/).every((part) => command.includes(part) || label.includes(part))) return 620;
  if (subsequence(query, command)) return 420;
  return 0;
}

export function collectCommandSuggestions(query, { recent = [], custom = [], limit = 14 } = {}) {
  const normalized = String(query || '').trim().toLowerCase();
  if (!normalized) return [];
  const candidates = [
    ...recent.map((command) => ({ command, label: '最近使用', description: '当前会话最近执行', category: '最近' })),
    ...custom.map((item) => ({ command: item.command, label: item.name || item.description || '自定义指令', description: item.description || item.remark || '', category: '指令集', id: item.id })),
    ...commandCatalog,
  ];
  const unique = new Map();
  for (const item of candidates) {
    const key = item.command.trim().toLowerCase();
    if (!key || unique.has(key)) continue;
    unique.set(key, item);
  }
  return [...unique.values()]
    .map((item) => ({ ...item, score: scoreItem(item, normalized) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.command.length - b.command.length || a.command.localeCompare(b.command))
    .slice(0, limit);
}
