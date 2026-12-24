# Onedrive 分发站点内容更改

## 1. 将 onedrive 更改为 Backblaze B2

现在 Microsoft 365 订阅已经到期，拟更改为 Backblaze B2

## 2. Backblaze B2 站点概览

```
1. 要转移到的存储桶为私有桶。
2. backblaze b2 相关链接将套 cf cdn，但是站点本身仍使用 vercel 来部署。
3. backblaze b2 里的文件提供了 SHA1。
4. 目前已知的限制是，下载大于 100M 文件时可能有次数的限制。来源：You can only download folders containing up to 5 files containing more than 0 and less than 100 MB from the Web GUI. Please use the command line for large files. LINK: https://www.backblaze.com/b2/docs/quick_command_line.html
```

## 3. 主要参考链接

[Deliver Private Backblaze B2 Content Through Cloudflare CDN](https://www.backblaze.com/docs/cloud-storage-deliver-private-backblaze-b2-content-through-cloudflare-cdn)

## 4. 交付时需要提供的额外内容

```
1. backblaze b2 套 cf cdn 的文档
2. 分发站点的相关迁移到 Backblaze B2 操作文档。
```

