/** The languages served by the typed adapter. Java and Kotlin share one, so calls between them resolve; so do C and C++. */
import { createTypedAdapter } from './adapter.mjs';
import * as specs from './specs.mjs';

const one = (id, languages, limitations) => createTypedAdapter({ id: `${id}-tree-sitter`, version: '1.0.0', languages, limitations });

export const typedAdapters = [
  one('go', { go: { grammar: 'go', spec: specs.go, extensions: ['.go'] } }, ['Interfaces are matched by method names, arity and first result type.']),
  one('jvm', { java: { grammar: 'java', spec: specs.java, extensions: ['.java'] }, kotlin: { grammar: 'kotlin', spec: specs.kotlin, extensions: ['.kt'] } }, ['Generated members (Lombok, data class copies) are not known.']),
  one('csharp', { csharp: { grammar: 'c_sharp', spec: specs.csharp, extensions: ['.cs'] } }),
  one('php', { php: { grammar: 'php', spec: specs.php, extensions: ['.php'] } }, ['Magic methods and facades are not followed.']),
  one('ruby', { ruby: { grammar: 'ruby', spec: specs.ruby, extensions: ['.rb'] } }, ['Ruby declares no types: only constructor calls, self and constants identify a receiver.']),
  one('swift', { swift: { grammar: 'swift', spec: specs.swift, extensions: ['.swift'] } }),
  one('c', { c: { grammar: 'cpp', spec: specs.cpp, extensions: ['.c', '.h'] }, cpp: { grammar: 'cpp', spec: specs.cpp, extensions: ['.cc', '.cpp', '.hpp', '.cxx', '.hh'] } }, ['The preprocessor does not run; function pointers and macros that call functions are not followed.'])
];
