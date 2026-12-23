// O Next instala `globalThis.AsyncLocalStorage` ao subir o servidor
// (node-environment-baseline); sem isso, o `workAsyncStorage` dele vira um
// substituto que recusa `.run()`. Os testes que simulam uma requisição do
// Next (src/lib/tenant-context.test.ts, tests/integration/tenant-request-scope.test.ts)
// precisam do mesmo ambiente.
import "next/dist/server/node-environment-baseline";
