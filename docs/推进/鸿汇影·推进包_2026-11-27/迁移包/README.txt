鸿汇影 · 开发环境迁移包（方向十 · 线三单机工具）
================================================

为什么先做这个
17 个方向里，它是唯一「无前置、复用约 75%、当天能验完」的一个：不用证书、不用设备、不联网。
做成了，换机/重装/帮人装机就是五分钟的事；做不成，其余方向也不用指望更快。

它做什么
snapshot.js —— 把开发环境的关键配置打成一份加密快照（snapshot.json）
restore.js  —— 从快照在新机器/新目录还原，逐个校验 SHA256，失败就报失败

收什么（8 个文件，不含源码与 node_modules）
  .env                                      口令与端点配置
  server/public-endpoint.json               公网端点
  harmony\signing\keys-kaihong\*            证书、Profile、CSR、p12 共 6 件
每条都记 size + sha256，清单写在快照明文的 manifest 里，内容全部是密文。

怎么用（node 路径：C:\Users\admin\HongHubTools\node\node.exe）
导出：
  node snapshot.js --repo "C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop" --out "D:\迁移\snapshot.json" --pass "你的口令"

还原（默认不覆盖已有文件，加 --force 才覆盖）：
  node restore.js --in "D:\迁移\snapshot.json" --out "D:\新环境" --pass "你的口令"

安全设计
1. 口令不进快照：scrypt(16384,8,1) 派生出 AES-256-GCM 密钥，快照里只有 salt/iv/tag。
2. 口令错 = 直接解密失败退出（本次实测：错口令 exit=4，不会产出半截明文）。
3. 还原时先比 sha256 再落盘，落盘后再读回比一次；任何一条不符即计失败并 exit=5。
4. 源文件只读，输出永远另存。

本次实测（2026-11-27，本机 DESKTOP-CC04793）
  导出 8 个文件 → 还原 8/8 OK → 抽查 .env / kaihong.p12 / app.cer 三方哈希全部 SAME
  → 错口令解密被拒（exit=4）
  结论：MVP 通过。快照样例留在 %TEMP%\kh_mig_568839811\snapshot.json 供复看（临时目录，重启即清）。

还没做的（下一步，不吹成已完工）
1. 托盘壳：现在是两条 node 命令，还不是「双击无窗口」的单文件 exe。
2. 口令记忆：每次手输；应改成本机凭据库或一个 .key 文件（同一套加密，别退回明文）。
3. 跨机器路径重映射：现在按仓库内相对路径还原，够用；若目标机仓库路径不同，需要 --repo-out 参数。
4. 只覆盖「配置与密钥」：不含 node_modules、dist、缓存。这是有意的——迁移包该小、该快、该密。
