# Reader Font Licenses

本目录下阅读正文字体子集均以 SIL Open Font License 1.1（OFL 1.1）授权，
由官方发行版本裁剪生成。以下为完整 OFL 1.1 原文、来源与 Reserved Font Name（RFN）说明。

## 来源与产物

| 内部 family | 上游仓库@tag | 原始文件名 | 原始字节 | 产物文件 | 产物字节 | 目标 UPEM |
|---|---|---|---|---|---|---|
| GlintReaderKaiRegular | lxgw/LxgwWenKai@v1.530 | LXGWWenKai-Regular.ttf | 25,928,940 | GlintReaderKai-Regular.ttf | 3,498,892 | 864 |
| GlintReaderFangSongRegular | TrionesType/zhuque@v0.212 | ZhuqueFangsong-v0.212.zip | 5,743,932 | GlintReaderFangSong-Regular.ttf | 4,493,892 | 300 |

为满足资源大小预算，脚本使用 fontTools `scale_upem` 重新量化轮廓坐标。
按 28dp 字号换算，楷体与仿宋的单次坐标取整误差分别不超过 0.017dp 与 0.047dp。
每份 TTF 的 OpenType `name` 表也保存完整版权声明及 OFL 1.1 文本。

### 霞鹜文楷（LXGW WenKai）

- 上游：<https://github.com/lxgw/LxgwWenKai>，发行 tag `v1.530`
- 原始文件：`LXGWWenKai-Regular.ttf`（sha256 `2d73eea94ad808999d90c0000c239a84a33b09d4bc6ab6c5b8bbf1eda8a7fc8b`）
- 许可证原文：<https://raw.githubusercontent.com/lxgw/LxgwWenKai/v1.530/OFL.txt>
- 版权：Copyright 2021-2026 LXGW；含 Fontworks Klee（Copyright 2020 The Klee Project Authors）
- RFN：`霞鹜, 霞鶩, 落霞孤鹜, 落霞孤鶩, LXGW`。本项目子集为 Modified Version，内部 family 重命名为
  `GlintReaderKaiRegular`，未使用任何保留字体名，符合 OFL 1.1 第 3 条。

### 朱雀仿宋（Zhuque Fangsong）

- 上游：<https://github.com/TrionesType/zhuque>，发行 tag `v0.212`
- 原始文件：`ZhuqueFangsong-v0.212.zip`（sha256 `bb8b661a7643d2296a72d9d10530a00949419c4e527fb61783f73c2ba1a8c062`）
  压缩包内的字体为 `ZhuqueFangsong-Regular.ttf`。
- 许可证原文：<https://raw.githubusercontent.com/TrionesType/zhuque/v0.212/LICENSE.txt>
- 版权：Copyright (c) 2023, Zhejiang JadeFoci Techonology Co. LTD (https://www.jadefoci.com/)
- 西文与部分符号源自 Alegreya，同按 OFL 1.1 授权。Copyright 2011 The Alegreya Project Authors (https://github.com/huertatipografica/Alegreya)。
  <https://github.com/TrionesType/zhuque/blob/v0.212/README.md> · <https://github.com/huertatipografica/Alegreya/blob/master/OFL.txt>
- RFN 说明：朱雀仿宋 v0.212 的 LICENSE.txt 原文为标准 OFL 1.1 文本，未附带
  "with Reserved Font Name" 声明，即上游未保留任何 Reserved Font Name。
  本项目子集为 Modified Version，内部 family 重命名为 `GlintReaderFangSongRegular`，
  不涉及任何 RFN 限制；OFL 1.1 第 2、5 条（保留版权与许可证声明、整体同许可分发）照常适用。

裁剪字表覆盖 ASCII、Latin-1、GB2312 与排版标点中上游已有的码点。
保留阅读正文所需 OpenType layout features（ccmp/locl/mark/mkmk/kern/liga/calt/rlig/vert/vertv2/vrt2）。

---

## OFL 1.1 原文（霞鹜文楷 OFL.txt）

```text
Copyright 2021-2026 LXGW (https://github.com/lxgw/LxgwWenKai), with Reserved Font Name '霞鹜', '霞鶩', '落霞孤鹜', '落霞孤鶩' and 'LXGW'. [ADDITIONAL PERMISSION] The Reserved Font Names '霞鹜', '霞鶩', '落霞孤鹜', '落霞孤鶩' and 'LXGW' may continue to be used in Modified Versions recompiled from the Original Version, without modifications to the font source code; or in Modified Versions subsetted or converted to other formats (e.g., WOFF/WOFF2) solely for web font delivery, provided such Modified Versions are not made available as installable desktop fonts (e.g., on mainstream platforms like Google Fonts, or third-party non-commercial platforms recognized by the author @lxgw; other web font platforms please contact the author @lxgw for confirmation).
Copyright 2020 The Klee Project Authors (https://github.com/fontworks-fonts/Klee)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
https://openfontlicense.org


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded, 
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

---

## OFL 1.1 原文（朱雀仿宋 LICENSE.txt）

```text
Copyright (c) 2023, Zhejiang JadeFoci Techonology Co. LTD 
(https://www.jadefoci.com/)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded, 
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```
