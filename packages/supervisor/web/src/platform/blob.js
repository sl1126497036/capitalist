/**
 * Blob 适配：将二进制数据读取为 data URL。FileReader 只在本文件使用。
 */

// 读取为 `data:` URL；读取失败时按空字符串处理，调用方跳过对应图片。
export function dataUrlOf(blob) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result || ""));
    fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(blob);
  });
}

// 将图片 URL 解码为 PNG Blob：剪贴板的 image/png 仅接受 PNG。
export async function pngOf(url) {
  const img = await new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error("图片解码失败"));
    i.src = url;
  });
  const c = document.createElement("canvas");
  c.width = img.naturalWidth || img.width;
  c.height = img.naturalHeight || img.height;
  const g = c.getContext("2d");
  if (!g || !c.width || !c.height) throw new Error("图片尺寸不可用");
  g.drawImage(img, 0, 0);
  return await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("PNG 编码失败"))), "image/png"));
}
