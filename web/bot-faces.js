/**
 * Built-in bot faces.
 *
 * A face is a closed set of silhouettes with a colour and eye placement,
 * drawn as inline SVG so it scales from a 22px rail chip to a 58px creator
 * preview without a second asset request. The set is deliberately small and
 * expressive: every shape reads as a character at chat size, not as a generic
 * coloured circle.
 *
 * When a bot has no chosen shape, the id is derived from its name with FNV-1a
 * and folded into the first 16 shapes, so the same bot always looks the same
 * after a restart.
 *
 * Loaded as a classic script before app.js; nothing here is bundled, so the
 * face set can change without touching the chat client.
 */
(function (global) {
  "use strict";

  var BOT_FACES = [
    { id: "tri", name: "尖尖", color: "#f2545b", body: '<polygon points="50,4 96,90 4,90"/>', eyes: { x: 50, y: 64, scale: 0.92 } },
    { id: "dot", name: "圆圆", color: "#f47b2a", body: '<circle cx="50" cy="52" r="38"/>', eyes: { x: 50, y: 47, tilt: 14 } },
    { id: "arch", name: "拱拱", color: "#c8553c", body: '<path d="M14 86 V50 A36 36 0 0 1 86 50 V78 Q86 86 78 86 H22 Q14 86 14 78 Z"/>', eyes: { x: 50, y: 52 } },
    { id: "star", name: "星星", color: "#f4b13a", body: '<polygon points="50,8 61,38 93,38 67,58 77,90 50,70 23,90 33,58 7,38 39,38"/>', eyes: { x: 50, y: 56, scale: 0.8, ink: true } },
    { id: "clover", name: "四叶", color: "#9bcb47", body: '<rect x="34" y="36" width="32" height="32" rx="16"/><rect x="36" y="34" width="28" height="28" rx="14" transform="rotate(45 50 50)"/>', eyes: { x: 50, y: 52, ink: true } },
    { id: "pill", name: "胶囊", color: "#34b985", body: '<rect x="8" y="29" width="84" height="48" rx="24"/>', eyes: { x: 50, y: 53 } },
    { id: "hex", name: "六角", color: "#13a39c", body: '<polygon points="50,10 88,30 88,74 50,94 12,74 12,30"/>', eyes: { x: 50, y: 51, kind: "round" } },
    { id: "cloud", name: "云朵", color: "#3fa7f0", body: '<rect x="10" y="46" width="80" height="40" rx="20"/><circle cx="35" cy="47" r="21"/><circle cx="60" cy="41" r="25"/>', eyes: { x: 50, y: 60 } },
    { id: "gem", name: "菱菱", color: "#9b4dca", body: '<rect x="21" y="23" width="58" height="58" rx="17" transform="rotate(45 50 52)"/>', eyes: { x: 50, y: 51, scale: 0.9 } },
    { id: "cone", name: "紫锥", color: "#7a5af8", body: '<polygon points="50,101 2,10 98,10"/>', eyes: { x: 50, y: 36, scale: 0.92, kind: "closed" } },
    { id: "bloom", name: "花花", color: "#ee5f9e", body: '<circle cx="50" cy="52" r="23"/><circle cx="50" cy="24" r="15"/><circle cx="74" cy="44" r="15"/><circle cx="69" cy="74" r="15"/><circle cx="31" cy="74" r="15"/><circle cx="26" cy="44" r="15"/>', eyes: { x: 50, y: 53, scale: 0.85 } },
    { id: "egg", name: "蛋蛋", color: "#eadcc5", body: '<ellipse cx="50" cy="52" rx="32" ry="39"/>', eyes: { x: 50, y: 48, kind: "round", ink: true, gap: 19 } },
    { id: "drop", name: "水滴", color: "#8e95a2", body: '<path d="M42 21 Q50 9 58 21 C64 30 86 44 86 62 C86 80 70 92 50 92 C30 92 14 80 14 62 C14 44 36 30 42 21 Z"/>', eyes: { x: 50, y: 63 } },
    { id: "blob", name: "团子", color: "#8b5b3c", body: '<path d="M30 18 C46 9 72 13 82 30 C93 47 89 71 73 83 C57 95 30 92 18 76 C6 60 13 28 30 18 Z"/>', eyes: { x: 50, y: 50, kind: "closed" } },
    { id: "bar", name: "长条", color: "#2c3d85", body: '<rect x="27" y="8" width="46" height="88" rx="23"/>', eyes: { x: 50, y: 36, scale: 0.92 } },
    { id: "block", name: "方块", color: "#2f3036", body: '<rect x="13" y="15" width="74" height="74" rx="21"/>', eyes: { x: 50, y: 50, tilt: 14 } },
    { id: "tv", name: "小屏", color: "#4f5bd5", body: '<rect x="10" y="30" width="80" height="60" rx="18"/><rect x="47" y="8" width="6" height="26" rx="3" transform="rotate(-28 50 32)"/><rect x="47" y="8" width="6" height="26" rx="3" transform="rotate(28 50 32)"/>', eyes: { x: 50, y: 59 } },
    { id: "heart", name: "心心", color: "#c026d3", body: '<path d="M50 22 C53 16 58 12 65 12 C78 12 90 22 90 38 C90 60 64 80 55 87 Q50 91 45 87 C36 80 10 60 10 38 C10 22 22 12 35 12 C42 12 47 16 50 22 Z"/>', eyes: { x: 50, y: 45, scale: 0.9 } },
    { id: "bunny", name: "兔兔", color: "#0f8a5f", body: '<circle cx="50" cy="62" r="30"/><rect x="28" y="6" width="16" height="46" rx="8"/><rect x="56" y="6" width="16" height="46" rx="8"/>', eyes: { x: 50, y: 63, scale: 0.9 } },
    { id: "octa", name: "八角", color: "#d4a017", body: '<polygon points="50,10 77,21 90,50 77,79 50,90 23,79 10,50 23,21"/>', eyes: { x: 50, y: 52, ink: true } },
    { id: "pent", name: "五边", color: "#0b7fab", body: '<polygon points="50,8 92,42 76,90 24,90 8,42"/>', eyes: { x: 50, y: 56 } },
    { id: "house", name: "小屋", color: "#6f8f2e", body: '<polygon points="50,8 92,46 92,90 8,90 8,46"/><rect x="38" y="62" width="24" height="28" rx="4"/>', eyes: { x: 50, y: 63 } },
    { id: "shield", name: "盾盾", color: "#b8323f", body: '<path d="M50 8 C62 14 74 16 84 16 Q88 16 88 20 V48 C88 70 72 86 50 94 C28 86 12 70 12 48 V20 Q12 16 16 16 C26 16 38 14 50 8 Z"/>', eyes: { x: 50, y: 47 } },
    { id: "cat", name: "喵喵", color: "#f08a63", body: '<rect x="12" y="30" width="76" height="60" rx="24"/><polygon points="14,46 22,8 48,32"/><polygon points="86,46 78,8 52,32"/>', eyes: { x: 50, y: 60 } },
    { id: "ghost", name: "飘飘", color: "#a9b6dc", body: '<path d="M18 50 C18 26 32 12 50 12 C68 12 82 26 82 50 V84 Q76 92 70 85 Q64 79 58 86 Q50 94 42 86 Q36 79 30 85 Q24 92 18 84 Z"/>', eyes: { x: 50, y: 46, ink: true } },
    { id: "lens", name: "放大镜", color: "#14aec4", body: '<circle cx="44" cy="44" r="34"/><rect x="66" y="58" width="17" height="38" rx="8.5" transform="rotate(-45 74.5 77)"/>', eyes: { x: 44, y: 44, scale: 0.95 } },
    { id: "duo", name: "俩俩", color: "#8a3b7a", body: '<circle cx="34" cy="60" r="26"/><circle cx="62" cy="46" r="32"/>', eyes: { x: 62, y: 46, scale: 0.9 } },
    { id: "box", name: "箱箱", color: "#c4955a", body: '<rect x="14" y="36" width="72" height="54" rx="12"/><rect x="8" y="20" width="84" height="22" rx="9"/>', eyes: { x: 50, y: 63, ink: true } },
  ];

  var AUTO_FACE_IDS = BOT_FACES.slice(0, 16).map(function (face) { return face.id; });

  function faceById(id) {
    for (var i = 0; i < BOT_FACES.length; i += 1) {
      if (BOT_FACES[i].id === id) return BOT_FACES[i];
    }
    return BOT_FACES[0];
  }

  function isFaceId(id) {
    return BOT_FACES.some(function (face) { return face.id === id; });
  }

  function faceIdForName(name) {
    var seed = String(name || "");
    var hash = 2166136261;
    for (var i = 0; i < seed.length; i += 1) {
      hash ^= seed.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return AUTO_FACE_IDS[Math.abs(hash) % AUTO_FACE_IDS.length];
  }

  function eyeRects(face) {
    var eyes = face.eyes || {};
    var x = eyes.x === undefined ? 50 : eyes.x;
    var y = eyes.y === undefined ? 50 : eyes.y;
    var scale = eyes.scale === undefined ? 1 : eyes.scale;
    var gap = eyes.gap === undefined ? 13 : eyes.gap;
    var w = 7 * scale;
    var h = eyes.kind === "closed" ? 2.4 * scale : 9 * scale;
    var paint = eyes.ink ? "#2b2b33" : "#ffffff";
    var left = '<rect x="' + (x - gap - w / 2).toFixed(1) + '" y="' + (y - h / 2).toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="' + (h / 2).toFixed(1) + '" fill="' + paint + '"/>';
    var right = '<rect x="' + (x + gap - w / 2).toFixed(1) + '" y="' + (y - h / 2).toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="' + (h / 2).toFixed(1) + '" fill="' + paint + '"/>';
    return left + right;
  }

  function faceSvg(faceOrId, color) {
    var face = typeof faceOrId === "string" ? faceById(faceOrId) : faceOrId;
    var paint = color || face.color;
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" aria-hidden="true" style="width:100%;height:100%;display:block">' +
      '<g fill="' + paint + '">' + face.body + "</g>" + eyeRects(face) + "</svg>"
    );
  }

  global.NovaFaces = {
    FACES: BOT_FACES,
    AUTO_FACE_IDS: AUTO_FACE_IDS,
    faceById: faceById,
    isFaceId: isFaceId,
    faceIdForName: faceIdForName,
    faceSvg: faceSvg,
  };
})(typeof window !== "undefined" ? window : globalThis);
