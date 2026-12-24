/**
 * 风格与架构规则扫描（S1–S9、A1–A13）。
 *
 * 采集脚本与测试共用本文件的扫描结果，避免两套实现逐渐分叉。
 * 本文件只读源码，不依赖 dist 产物。
 */

const ts = require("typescript");
const {readdirSync, readFileSync, statSync} = require("node:fs");
const {join, relative, basename} = require("node:path");

/** 各类阈值。修改此处即修改规则。 */
const LIMITS = {
  functionLines: 60, // 单个函数行数
  localVars: 15, // 单个函数局部变量个数
  commentBlockLines: 6, // 长块注释行数门槛
  params: 4, // 函数参数个数
  publicMethods: 12, // 单个类的 public 实例方法数
};

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out.sort();
}

/** 顶层声明是否为 export。 */
function isExported(node) {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

/** 顶层声明是否带有 static。 */
function isStatic(node) {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.StaticKeyword);
}

/** 顶层声明是否带有 private / protected。 */
function isNonPublic(node) {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some(
    (m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword,
  );
}

/** 工具类只允许出现在 kernel/util 下。 */
const UTIL_DIR = "src/kernel/util/";

/** 库入口：全仓唯一的重导出文件，文件名即包名。 */
const ENTRY_FILE = "src/Capitalist.ts";

/**
 * 扫描 src 全量源码。
 *
 * 返回三组结果：entry 为条目类规则（键必须与基线一致），byFile 为按文件计数，
 * sets 为集合类规则（同名类型、同名文件、重复静态方法）。
 */
function scanSource(srcDir, pkgDir) {
  const entry = {
    S1: new Map(),
    S2: new Map(),
    S4: new Map(),
    S5: new Map(),
    S7: new Map(),
    A1: new Map(),
    A2: new Map(),
    A3: new Map(),
    A4: new Map(),
    A5: new Map(),
    A6: new Map(),
    A7: new Map(),
    A9: new Map(),
    A10: new Map(),
    A11: new Map(),
    A12: new Map(),
    A13: new Map(),
  };
  const byFile = {S6: new Map(), S8: new Map()};
  const types = new Map();
  const filesByBase = new Map();
  const staticsByUtilClass = new Map();

  for (const file of walk(srcDir)) {
    // Windows 下 relative 返回反斜杠，统一成正斜杠以匹配基线键；POSIX 上替换为空操作。
    const rel = relative(pkgDir, file).replace(/\\/g, "/");
    const text = readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
    const endLine = (n) => sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;

    filesByBase.set(basename(file), [...(filesByBase.get(basename(file)) ?? []), rel]);

    // 导出类型名，供 S3 比对
    for (const st of sf.statements) {
      if (!isExported(st)) continue;
      if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) {
        const name = st.name.text;
        types.set(name, [...(types.get(name) ?? []), rel]);
      }
    }

    // S6：长块注释
    let s6 = 0;
    const blockRe = /\/\*[\s\S]*?\*\//g;
    let bm;
    while ((bm = blockRe.exec(text))) {
      if (bm[0].split("\n").length >= LIMITS.commentBlockLines) s6 += 1;
    }
    if (s6 > 0) byFile.S6.set(rel, s6);

    // S7：重复 import 与迟到 import
    const specs = [];
    let seenNonImport = false;
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st)) {
        const spec = st.moduleSpecifier?.getText(sf).replace(/^["']|["']$/g, "") ?? "";
        specs.push(spec);
        if (seenNonImport) entry.S7.set(`${rel}::${spec}`, {kind: "late"});
      } else {
        seenNonImport = true;
      }
    }
    const specCount = new Map();
    for (const s of specs) specCount.set(s, (specCount.get(s) ?? 0) + 1);
    for (const [spec, n] of specCount) {
      if (n > 1) entry.S7.set(`${rel}::${spec}`, {kind: "dup", count: n});
    }

    // S5 需判定哪些名称属于可调用的函数绑定
    const fnBindings = new Set();
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st) && st.name) fnBindings.add(st.name.text);
      if (ts.isImportDeclaration(st) && st.importClause?.namedBindings) {
        const nb = st.importClause.namedBindings;
        if (ts.isNamedImports(nb)) for (const el of nb.elements) fnBindings.add(el.name.text);
        else if (ts.isNamespaceImport(nb)) fnBindings.add(nb.name.text);
      }
    }

    let s8 = 0;
    let topFunctions = 0;
    let classCount = 0;
    let exportedClasses = 0;

    const visit = (n) => {
      // 函数行数、局部变量、参数个数
      if (
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n)
      ) {
        const len = endLine(n) - lineOf(n) + 1;
        let vars = 0;
        const countVars = (m) => {
          if (ts.isVariableDeclarationList(m)) {
            for (const d of m.declarations) if (ts.isIdentifier(d.name)) vars += 1;
          }
          ts.forEachChild(m, countVars);
        };
        if (n.body) countVars(n.body);
        const name = n.name && ts.isIdentifier(n.name) ? n.name.text : "(anonymous)";
        const at = lineOf(n);
        if (len > LIMITS.functionLines) entry.S1.set(`${rel}::${name}`, {lines: len});
        if (vars > LIMITS.localVars) entry.S2.set(`${rel}::${name}`, {vars});
        if (n.parameters && n.parameters.length > LIMITS.params) {
          entry.A7.set(`${rel}::${name}`, {params: n.parameters.length});
        }
      }

      // 蛇形局部变量、向函数对象设置属性
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
        const name = n.name.text;
        const upperConst = /^[A-Z][A-Z0-9_]*$/.test(name);
        const testHook = name.startsWith("__");
        if (name.includes("_") && !upperConst && !testHook) s8 += 1;
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        n.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        ts.isPropertyAccessExpression(n.left)
      ) {
        let base = n.left.expression;
        while (ts.isAsExpression(base) || ts.isParenthesizedExpression(base)) base = base.expression;
        if (ts.isIdentifier(base) && (fnBindings.has(base.text) || n.left.name.text.startsWith("__"))) {
          entry.S5.set(`${rel}::${base.text}.${n.left.name.text}`, {});
        }
      }

      // 类：public 方法数、静态方法、后缀与目录是否匹配
      if (ts.isClassDeclaration(n) && n.name) {
        classCount += 1;
        const cls = n.name.text;
        const publicMethods = n.members.filter(
          (m) => ts.isMethodDeclaration(m) && !isNonPublic(m) && !isStatic(m),
        ).length;
        if (publicMethods > LIMITS.publicMethods) entry.A6.set(`${rel}::${cls}`, {methods: publicMethods});
        if (isExported(n)) exportedClasses += 1;

        const utilPlacementOk = rel.startsWith(UTIL_DIR) && cls.endsWith("Utils");
        if (cls.endsWith("Utils") && !utilPlacementOk) {
          entry.A3.set(`${rel}::${cls}`, {where: rel});
        }
        if (cls.endsWith("Service") && !rel.startsWith("src/service/")) {
          entry.A4.set(`${rel}::${cls}`, {suffix: "Service"});
        }
        // Store 只允许出现在记录层或领域层：领域目录内的 Store 是所在域唯一的读写位置。
        if (cls.endsWith("Store") && !rel.startsWith("src/model/") && !rel.startsWith("src/domain/")) {
          entry.A4.set(`${rel}::${cls}`, {suffix: "Store"});
        }
        if (cls.endsWith("Gateway") && !rel.startsWith("src/adapter/")) {
          entry.A4.set(`${rel}::${cls}`, {suffix: "Gateway"});
        }
        // A11：非工具类的类级静态方法。工具类（`*Utils`、`src/kernel/util/`）使用静态方法合理，
        // 其余类属于可复用的服务，采用单例 `Foo.of()`，方法定义在实例上。
        const isUtilClass = cls.endsWith("Utils") || rel.startsWith("src/kernel/util/");
        if (!isUtilClass) {
          const allowed = new Set(["of", "instance", "create"]);
          for (const m of n.members) {
            if (!ts.isMethodDeclaration(m) || !isStatic(m) || !m.name || !ts.isIdentifier(m.name)) continue;
            // 私有静态是工厂的实现细节，随工厂一并处理，不计入对外形态。
            if (isNonPublic(m)) continue;
            if (allowed.has(m.name.text)) continue;
            // 返回自身的静态方法是工厂（`WorkerHandle.start`），Java 中同样允许。
            const rt = m.type ? m.type.getText(sf) : "";
            if (rt === cls || rt === `Promise<${cls}>`) continue;
            entry.A11.set(`${rel}::${cls}.${m.name.text}`, {});
          }
        }

        // A10：类内静态可写集合。静态可写集合实为换了位置的模块级状态，跨实例共享、测试相互污染。
        for (const m of n.members) {
          if (!ts.isPropertyDeclaration(m) || !isStatic(m) || !m.name || !ts.isIdentifier(m.name)) continue;
          const init = m.initializer;
          const isCollection =
            init &&
            ts.isNewExpression(init) &&
            ts.isIdentifier(init.expression) &&
            ["Map", "Set", "WeakMap", "WeakSet"].includes(init.expression.text);
          // 全大写的是常量表（工具白名单、状态枚举），只读语义由约定保证，不计为状态。
          if (isCollection && !/^[A-Z][A-Z0-9_]*$/.test(m.name.text)) {
            entry.A10.set(`${rel}::${cls}.${m.name.text}`, {kind: "static-collection"});
          }
        }
        if (cls.endsWith("Utils")) {
          const names = n.members
            .filter((m) => ts.isMethodDeclaration(m) && isStatic(m) && m.name && ts.isIdentifier(m.name))
            .map((m) => m.name.text);
          staticsByUtilClass.set(`${rel}::${cls}`, names);
        }
      }

      ts.forEachChild(n, visit);
    };
    visit(sf);

    // A1：顶层 function 声明
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st)) topFunctions += 1;
    }
    if (topFunctions > 0) entry.A1.set(rel, {functions: topFunctions});

    // A2：模块级可变状态
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st)) continue;
      if (!ts.isVariableStatement(st)) continue;
      const isLet = (st.declarationList.flags & ts.NodeFlags.Let) !== 0;
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const init = d.initializer;
        const mutableLiteral =
          init && ts.isObjectLiteralExpression(init) && d.name.text === "state";
        const mutableCollection =
          init &&
          ts.isNewExpression(init) &&
          ts.isIdentifier(init.expression) &&
          ["Map", "Set", "WeakMap", "WeakSet"].includes(init.expression.text);
        if (isLet || mutableLiteral || mutableCollection) {
          entry.A2.set(`${rel}::${d.name.text}`, {kind: isLet ? "let" : "collection"});
        }
      }
    }

    // S4：模块级方法袋对象（所有属性都是函数）。全大写名称为常量表（命令表、端口表），按数据处理，不计为方法袋。
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        if (/^[A-Z][A-Z0-9_]*$/.test(d.name.text)) continue;
        const init = d.initializer;
        if (!ts.isObjectLiteralExpression(init) || init.properties.length === 0) continue;
        const allMethod = init.properties.every(
          (prop) =>
            ts.isMethodDeclaration(prop) ||
            (ts.isPropertyAssignment(prop) &&
              (ts.isFunctionExpression(prop.initializer) || ts.isArrowFunction(prop.initializer))),
        );
        if (allMethod) entry.S4.set(`${rel}::${d.name.text}`, {methods: init.properties.length});
      }
    }

    // A5：barrel 只允许是库入口。目录内出现 index.ts 即视作 barrel，库入口本身除外。
    if (basename(file) === "index.ts" && rel !== ENTRY_FILE) {
      const onlyReexports = sf.statements.every(
        (st) => ts.isImportDeclaration(st) || ts.isExportDeclaration(st) || ts.isExportAssignment(st),
      );
      if (onlyReexports) entry.A5.set(rel, {});
    }

    // A9：一个文件只有一个导出类时，文件名必须与类名一致
    const exportedClassNames = sf.statements
      .filter((st) => ts.isClassDeclaration(st) && st.name && isExported(st))
      .map((st) => st.name.text);
    if (exportedClassNames.length === 1 && basename(file, ".ts") !== exportedClassNames[0]) {
      entry.A9.set(`${rel}::${exportedClassNames[0]}`, {file: basename(file)});
    }

    // A12：文件名一律 PascalCase，不设例外。入口名为 `Capitalist.ts`，类型契约名为 `Types.ts`，均按此规则命名。
    if (!/^[A-Z]/.test(basename(file, ".ts"))) {
      entry.A12.set(rel, {file: basename(file)});
    }

    // A13：纯转发文件（每条语句都是 import 或带来源的 export-from）只有库入口允许。
    const forwardsOnly =
      sf.statements.length > 0 &&
      sf.statements.every(
        (st) =>
          ts.isImportDeclaration(st) ||
          (ts.isExportDeclaration(st) && st.moduleSpecifier !== undefined) ||
          ts.isExportAssignment(st),
      );
    if (forwardsOnly && rel !== ENTRY_FILE) entry.A13.set(rel, {});

    if (s8 > 0) byFile.S8.set(rel, s8);
  }

  const s3 = new Map();
  for (const [name, files] of types) if (files.length > 1) s3.set(name, files);
  const s9 = new Map();
  for (const [base, files] of filesByBase) if (files.length > 1) s9.set(base, files);

  // A8：同一个静态方法名出现在两个以上工具类
  const staticOwners = new Map();
  for (const [owner, names] of staticsByUtilClass) {
    for (const name of names) staticOwners.set(name, [...(staticOwners.get(name) ?? []), owner]);
  }
  const a8 = new Map();
  for (const [name, owners] of staticOwners) if (owners.length > 1) a8.set(name, owners);

  return {entry, byFile, sets: {S3: s3, S9: s9, A8: a8}};
}

/** 条目类规则将 Map 转为基线中的数组；按文件规则与集合规则各自保留结构。 */
function toBaseline(measured) {
  const rules = {};
  for (const [id, map] of Object.entries(measured.entry)) {
    rules[id] = {cap: map.size, entries: [...map].map(([key, meta]) => ({key, ...meta}))};
  }
  for (const [id, map] of Object.entries(measured.byFile)) {
    const byFile = Object.fromEntries(map);
    rules[id] = {cap: [...map.values()].reduce((a, b) => a + b, 0), byFile};
  }
  for (const [id, map] of Object.entries(measured.sets)) {
    rules[id] = {cap: map.size, entries: [...map].map(([key, value]) => ({key, files: value}))};
  }
  return rules;
}

module.exports = {LIMITS, walk, scanSource, toBaseline, UTIL_DIR};
