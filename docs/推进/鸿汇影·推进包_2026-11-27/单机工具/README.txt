鸿工具 · 单机工具集（线三）—— 本轮两件 MVP
==========================================

一、vault.js 家庭资料柜（方向八）
  做到：建柜 / 入柜加密 / 列表 / 搜索 / 取出 / 全柜校验 / 回收站（查看·还原·彻底删除）/ 元数据修改 / 到期提醒
  实测（2026-11-27）：入柜 3 件 → 取出哈希一致 → 错口令 exit=4 → verify 3/3 OK
    → remove 后 2 条、restore 后 3 条 → 到期提醒命中 1 条（剩 18 天）
    → 篡改密文 1 字节：verify 报「解密失败」exit=5 → blobs 内搜不到明文
  实测（2026-12-02 补 1.7.116）：init 弱口令给提示 → add 后 index 无 src → edit 改名/加标签/设到期
    → get 两次，第二次 --force 自动备份为 out.txt.bak-时间戳 → 全部通过
  安全：scrypt(16384,8,1) 派生 + AES-256-GCM；口令不落盘；取出时比 sha256，不符拒写。
  注意：index.json 是明文（含文件名/标签/到期日），密文在 blobs/。文件名本身敏感的话，入柜时用 --name 起代号。
        src（源文件完整路径）默认不再写入，确实要留痕才加 --keep-src。
  没做：继承/授权设计（硬问题，后置）、托盘与 GUI、口令找回（没有找回落，忘了就是打不开——这是设计不是缺陷，但要知道）、
        单文件大小上限（仍整文件读进内存，2GB 以上的大件会吃内存）。

  常用：
    node vault.js init   --dir "D:\资料柜" --pass "口令"
    node vault.js add    --dir "D:\资料柜" --pass "口令" --file "D:\下载\保单.pdf" --name 车险保单 --tags 保单,车 --expires 2027-03-31
    node vault.js edit   --dir "D:\资料柜" --id <id> --name 车险保单(2027) --tags 保单,车险 --expires 2027-03-31
    node vault.js list   --dir "D:\资料柜"
    node vault.js find   --dir "D:\资料柜" 保单
    node vault.js get    --dir "D:\资料柜" --pass "口令" --id <id> --out "D:\取出\保单.pdf"
    node vault.js verify --dir "D:\资料柜" --pass "口令"
    node vault.js remove --dir "D:\资料柜" --id <id>
    node vault.js trash  --dir "D:\资料柜"
    node vault.js restore --dir "D:\资料柜" --id <id>
    node vault.js purge  --dir "D:\资料柜" --days 30
    node vault.js due    --dir "D:\资料柜" --days 30

二、clinic.js 复诊材料整理器（方向七）
  做到：模板 → 填写 → 导出一页纸（可打印 HTML，A4 适配、表格防跨页断开）→ PDF 直出 → 复诊日期提醒 → 多份记录历史对比
  三栏固定：症状（时间/部位/描述/程度）、用药（名称/剂量/频次/起止/效果/不良反应）、检查（只抄报告原文 + 单位 + 参考范围）+ 想问医生的问题
  边界写死：页尾固定一行「只整理原始记录，不做任何诊断、判断或用药建议」；代码里没有任何推荐逻辑。
  实测：模板生成 → 填 1+1+1+2 条 → 导出 2,128 B HTML，四节齐、提示在、特殊字符已转义；结构错（症状不是数组）exit=3 并逐条报出。
  实测（2026-12-02 补 1.7.116）：export 加 --pdf 直接出 PDF 144,564 B（调系统自带 Edge 无头打印，不需要装任何东西）；
    remind 按复诊日期排序并算出剩 N 天/已过期；compare 两份以上记录并列，正确列出新增用药、停用用药、新出现部位；
    模板占位记录也会被扫进来，正式用时目录只放真实记录。
  没做：附件（报告照片）归档（可与资料柜打通：报告照片入柜，一页纸引用）。

  常用：
    node clinic.js template --out 复诊记录.json
    （填写）
    node clinic.js export  --in 复诊记录.json --out 复诊一页纸.html --pdf
    node clinic.js remind  --dir "D:\复诊记录" --days 14
    node clinic.js compare --dir "D:\复诊记录"

三、和前面两件的关系
  迁移包（snapshot/restore.js，推进包根目录）与资料柜共用同一套 AES-256-GCM 写法；
  三件都遵守：源文件只读、输出另存、失败就报失败、不联网。
  下一件按落地路径顺序是「十四 局域网直连传输」——需要两台机器同时在线才能验，先不写。
