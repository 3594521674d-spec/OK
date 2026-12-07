// 面板静态资源以字符串 import（esbuild text loader，见 scripts/build.sh 与
// scripts/test.sh；与原来 Wrangler Text 模块规则等价）。
declare module '*.html' {
  const content: string
  export default content
}
declare module '*.css' {
  const content: string
  export default content
}
declare module '*/assets/app.js' {
  const content: string
  export default content
}
declare module '*/assets/style.css.txt' {
  const content: string
  export default content
}
declare module '*/assets/app.js.txt' {
  const content: string
  export default content
}
declare module '*/assets/login.html' {
  const content: string
  export default content
}
declare module '*/assets/login.js.txt' {
  const content: string
  export default content
}
