# 第三方软件及资源声明

`dsh-live2dcall` 的原创代码采用 [Apache License 2.0](LICENSE)。第三方软件和模型资源保留各自的许可条件。自 0.3.0 起，插件仅使用 Mochi2D 渲染模型，安装包不含 Live2D Cubism Core 或 Cubism Web Framework。

## 模型资源

安装包不含模型、贴图、动作和表情资源。使用或分发这些资源时，请遵守各权利人的授权条件。测试使用的 [DeepSeek-chan](https://www.bilibili.com/video/BV1KmxY66EZ3/) 由神宫凉子绘制并拆分，霓虹猫_NeonNeko 制作 Live2D 模型。

## Mochi2D 0.24.1

Copyright (c) 2026 Mochi2D contributors

`vendor/mochi2d/runtime.js` 由 [Mochi2D 0.24.1 源码](https://github.com/waifucave/Mochi2D/tree/c9076b1e1454332750061774a80dccf999231264) 中的模型解析、求值、动作、物理和 WebGL 渲染模块构建，适用 MIT 许可证。仓库保留许可证原文 `vendor/mochi2d/LICENSE`。构建时将该运行时编入 `lib/avatar-mochi-worker.js`，安装包随附许可证副本 `lib/Mochi2D-LICENSE.txt`。

以下保留 Mochi2D [第三方声明](https://github.com/waifucave/Mochi2D/blob/c9076b1e1454332750061774a80dccf999231264/THIRD_PARTY_NOTICES.md#musl) 中有关数学函数的原始许可和署名。

## musl

The float32 arctangent, sine and cosine in `src/core/math/libm32.ts` are
ported from musl's `src/math` (`atan2f.c`, `atanf.c`, `sinf.c`, `cosf.c`,
`__sindf.c`, `__cosdf.c`, `__rem_pio2f.c`, `__rem_pio2_large.c`). musl took
them from FreeBSD's msun; their float versions are by Ian Lance Taylor,
Cygnus Support, debugged and optimized by Bruce D. Evans.

```text
Copyright © 2005-2020 Rich Felker, et al.

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

The files themselves carry Sun's notice, which asks to be preserved:

```text
====================================================
Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.

Developed at SunPro, a Sun Microsystems, Inc. business.
Permission to use, copy, modify, and distribute this
software is freely granted, provided that this notice
is preserved.
====================================================
```

(`__rem_pio2_large.c` reads "Developed at SunSoft" in its third line.)
