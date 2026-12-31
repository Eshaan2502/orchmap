/**
 * Reads a TypeScript/JavaScript codebase as syntax only: no install and no
 * type-check needed. Knows each file's top-level declarations, what they refer
 * to across files, and the value of simple string constants.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { globRe, lineText } from "./mapfile.ts";
import type { Anchor } from "./types.ts";

const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP = /(^|\/)(node_modules|dist|build|out|\.next|coverage|vendor|__tests__|__mocks__|fixtures)\/|\.d\.[mc]?ts$|\.(test|spec|stories)\.[^/]+$|\.min\.js$/;
const MAX_BYTES = 1_000_000;

/** A top-level function, class or constant: the unit references are followed between. */
export interface Decl {
  file: string;
  name: string;
  node: ts.Node;
}

export interface Ref {
  decl: Decl;
  at: ts.Node;
}

interface FileInfo {
  sf: ts.SourceFile;
  decls: Map<string, Decl>;
  /** local name → where it comes from. name "*" is a namespace import. */
  imports: Map<string, { spec: string; name: string }>;
  reexports: Array<{ spec: string; name: string; as: string } | { spec: string; name: "*" }>;
}

export class Project {
  readonly root: string;
  readonly files = new Map<string, FileInfo>();
  private consts = new Map<string, Set<string>>();
  private objects = new Map<string, Map<string, string> | null>();
  private configs = new Map<string, ts.CompilerOptions>();
  private resolved = new Map<string, string | null>();
  private refCache = new Map<ts.Node, Ref[]>();
  private declByNode = new Map<ts.Node, Decl>();

  constructor(root: string, opts: { include?: string[]; exclude?: string[] } = {}) {
    this.root = fs.realpathSync(root);
    const inc = opts.include?.map(globRe);
    const exc = opts.exclude?.map(globRe) ?? [];
    for (const f of listFiles(this.root)) {
      if (!CODE.test(f) || SKIP.test(f)) continue;
      if (inc && !inc.some((r) => r.test(f))) continue;
      if (exc.some((r) => r.test(f))) continue;
      this.addFile(f);
    }
  }

  private addFile(file: string) {
    const full = path.join(this.root, file);
    let text: string;
    try {
      if (fs.statSync(full).size > MAX_BYTES) return;
      text = fs.readFileSync(full, "utf8");
    } catch {
      return; // listed by git but deleted, or unreadable
    }
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const info: FileInfo = { sf, decls: new Map(), imports: new Map(), reexports: [] };
    const add = (name: string, node: ts.Node) => {
      const d = { file, name, node };
      info.decls.set(name, d);
      this.declByNode.set(node, d);
    };
    for (const s of sf.statements) {
      if (ts.isFunctionDeclaration(s) && s.body) add(s.name?.text ?? "default", s);
      else if (ts.isClassDeclaration(s)) add(s.name?.text ?? "default", s);
      else if (ts.isExportAssignment(s)) add("default", s);
      else if (ts.isVariableStatement(s)) {
        for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name)) add(d.name.text, d);
      } else if (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier)) {
        const spec = s.moduleSpecifier.text;
        const c = s.importClause;
        if (!c) continue;
        if (c.name) info.imports.set(c.name.text, { spec, name: "default" });
        if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) info.imports.set(c.namedBindings.name.text, { spec, name: "*" });
        else if (c.namedBindings && ts.isNamedImports(c.namedBindings)) for (const e of c.namedBindings.elements) info.imports.set(e.name.text, { spec, name: (e.propertyName ?? e.name).text });
      } else if (ts.isExportDeclaration(s) && s.moduleSpecifier && ts.isStringLiteral(s.moduleSpecifier)) {
        const spec = s.moduleSpecifier.text;
        if (!s.exportClause) info.reexports.push({ spec, name: "*" });
        else if (ts.isNamedExports(s.exportClause)) for (const e of s.exportClause.elements) info.reexports.push({ spec, name: (e.propertyName ?? e.name).text, as: e.name.text });
      }
    }
    // const { x } = await import("./y") behaves like an import of x.
    walk(sf, (n) => {
      if (!ts.isVariableDeclaration(n) || !ts.isObjectBindingPattern(n.name) || !n.initializer) return;
      const init = ts.isAwaitExpression(n.initializer) ? n.initializer.expression : n.initializer;
      if (!ts.isCallExpression(init) || init.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
      const spec = init.arguments[0];
      if (!spec || !ts.isStringLiteralLike(spec)) return;
      for (const e of n.name.elements) if (ts.isIdentifier(e.name)) info.imports.set(e.name.text, { spec: spec.text, name: e.propertyName && ts.isIdentifier(e.propertyName) ? e.propertyName.text : e.name.text });
    });
    for (const d of info.decls.values()) this.indexConst(d);
    this.files.set(file, info);
  }

  private indexConst(d: Decl) {
    if (!ts.isVariableDeclaration(d.node) || !d.node.initializer) return;
    const init = unwrap(d.node.initializer);
    if (ts.isStringLiteralLike(init)) {
      if (!this.consts.has(d.name)) this.consts.set(d.name, new Set());
      this.consts.get(d.name)!.add(init.text);
    } else if (ts.isObjectLiteralExpression(init)) {
      const m = new Map<string, string>();
      for (const p of init.properties) if (ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer)) m.set(propName(p) ?? "", p.initializer.text);
      if (m.size) this.objects.set(d.name, this.objects.has(d.name) ? null : m);
    }
  }

  /** The string values an expression can have, as far as syntax tells. Empty when it cannot. */
  strings(e: ts.Expression | undefined): string[] {
    if (!e) return [];
    const x = unwrap(e);
    if (ts.isStringLiteralLike(x)) return [x.text];
    if (ts.isIdentifier(x)) {
      const v = this.consts.get(x.text);
      return v?.size === 1 ? [...v] : [];
    }
    if (ts.isConditionalExpression(x)) return [...new Set([...this.strings(x.whenTrue), ...this.strings(x.whenFalse)])];
    if (ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression)) {
      const v = this.objects.get(x.expression.text)?.get(x.name.text);
      return v ? [v] : [];
    }
    if (ts.isElementAccessExpression(x) && ts.isIdentifier(x.expression)) return [...(this.objects.get(x.expression.text)?.values() ?? [])];
    return [];
  }

  /** The package or file an identifier in a file was imported from. */
  importedFrom(file: string, name: string): string | null {
    return this.files.get(file)?.imports.get(name)?.spec ?? null;
  }

  anchor(node: ts.Node): Anchor {
    const sf = node.getSourceFile();
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const start = sf.getLineStarts()[line];
    const end = sf.getLineStarts()[line + 1] ?? sf.text.length;
    return { file: sf.fileName, line: line + 1, text: lineText(sf.text.slice(start, end)) };
  }

  /** The top-level declaration a node sits in; null for loose module code. */
  declOf(node: ts.Node): Decl | null {
    for (let n: ts.Node | undefined = node; n; n = n.parent) {
      const d = this.declByNode.get(n);
      if (d) return d;
    }
    return null;
  }

  /** The declarations a piece of code refers to, in order, types left out. */
  refs(node: ts.Node): Ref[] {
    const hit = this.refCache.get(node);
    if (hit) return hit;
    const file = node.getSourceFile().fileName;
    const info = this.files.get(file)!;
    const out: Ref[] = [];
    const seen = new Set<Decl>();
    const push = (d: Decl | null, at: ts.Node) => {
      if (!d || seen.has(d) || d.node === node) return;
      seen.add(d);
      out.push({ decl: d, at });
    };
    walk(node, (n) => {
      if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return false;
      if (!ts.isIdentifier(n)) return;
      const p = n.parent;
      if (ts.isPropertyAccessExpression(p) && p.name === n) {
        const ns = ts.isIdentifier(p.expression) ? info.imports.get(p.expression.text) : undefined;
        if (ns?.name === "*") push(this.exported(this.resolve(file, ns.spec), n.text), n);
        return;
      }
      if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isBindingElement(p) || ts.isParameter(p) || ts.isVariableDeclaration(p)) && p.name === n) return;
      const imp = info.imports.get(n.text);
      if (imp) push(this.exported(this.resolve(file, imp.spec), imp.name), n);
      else push(info.decls.get(n.text) ?? null, n);
    });
    this.refCache.set(node, out);
    return out;
  }

  private exported(file: string | null, name: string, depth = 0): Decl | null {
    const info = file ? this.files.get(file) : undefined;
    if (!info || depth > 8) return null;
    const own = info.decls.get(name);
    if (own) return own;
    for (const r of info.reexports) {
      if (r.name !== "*" && (r as { as: string }).as !== name) continue;
      const d = this.exported(this.resolve(file!, r.spec), r.name === "*" ? name : r.name, depth + 1);
      if (d) return d;
    }
    // import { x } from "./y"; export { x };
    const imp = info.imports.get(name);
    return imp && imp.name !== "*" ? this.exported(this.resolve(file!, imp.spec), imp.name, depth + 1) : null;
  }

  private resolve(from: string, spec: string): string | null {
    const key = `${path.dirname(from)}\0${spec}`;
    if (this.resolved.has(key)) return this.resolved.get(key)!;
    const r = ts.resolveModuleName(spec, path.join(this.root, from), this.options(path.dirname(path.join(this.root, from))), ts.sys).resolvedModule;
    const rel = r ? path.relative(this.root, r.resolvedFileName).split(path.sep).join("/") : null;
    const out = rel && this.files.has(rel) ? rel : null;
    this.resolved.set(key, out);
    return out;
  }

  private options(dir: string): ts.CompilerOptions {
    const hit = this.configs.get(dir);
    if (hit) return hit;
    let out: ts.CompilerOptions = { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, allowJs: true };
    for (let d = dir; ; d = path.dirname(d)) {
      const f = path.join(d, "tsconfig.json");
      if (fs.existsSync(f)) {
        const c = ts.convertCompilerOptionsFromJson(ts.readConfigFile(f, ts.sys.readFile).config?.compilerOptions ?? {}, d, f).options;
        out = { ...out, paths: c.paths, baseUrl: c.baseUrl, pathsBasePath: d };
        break;
      }
      if (d === this.root || d === path.dirname(d)) break;
    }
    this.configs.set(dir, out);
    return out;
  }
}

function listFiles(root: string): string[] {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
    const files = [...new Set(out.split("\0").filter(Boolean))];
    if (files.length) return files.sort();
  } catch {
    // not a git repository
  }
  const out: string[] = [];
  const go = (dir: string) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!e.name.startsWith(".") && !SKIP.test(`${rel}/`)) go(rel);
      } else if (e.isFile()) out.push(rel);
    }
  };
  go("");
  return out.sort();
}

/** Visit a node and everything under it; return false to skip a subtree. */
export function walk(node: ts.Node, fn: (n: ts.Node) => boolean | void) {
  if (fn(node) === false) return;
  ts.forEachChild(node, (c) => walk(c, fn));
}

export function unwrap(e: ts.Expression): ts.Expression {
  while (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e)) e = e.expression;
  return e;
}

export function propName(p: ts.ObjectLiteralElementLike): string | null {
  return p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : null;
}

export function prop(o: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const p of o.properties) {
    if (propName(p) !== name) continue;
    if (ts.isPropertyAssignment(p)) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p)) return p.name;
  }
  return undefined;
}

export const hasProp = (o: ts.ObjectLiteralExpression, ...names: string[]) => o.properties.some((p) => names.includes(propName(p) ?? ""));
