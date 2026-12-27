import {defineConfig} from 'vite'
import {compile} from 'tailwindcss'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'

const resolve=createRequire(import.meta.url).resolve
export default defineConfig({
  base:'./',
  // 외부 주소 예시가 들어간 미사용 유틸리티를 배포 CSS에서 제외한다.
  css:{postcss:{plugins:[{postcssPlugin:'local-resources',Rule(rule){
    if(rule.selector.startsWith('.univer-bg-')&&rule.selector.includes('example'))rule.remove()
  }}]}},
  plugins:[{
    // 한국어 작업대에는 한국어·영어 외의 선택적 문서 하이픈 사전을 배포하지 않는다.
    name:'workbench-dictionaries',enforce:'pre',
    transform(source,id){
      if(!id.includes('/@univerjs/engine-render/lib/es/doc-skeleton-'))return
      const block=/const PATTERN_LOADERS = \{[\s\S]*?\n\};/
      if(!block.test(source))throw Error('언어 사전 구조를 확인해 주세요.')
      return source.replace(block,table=>table.split('\n').filter(line=>
        !line.includes('import(')||/\["(?:ko|en)(?:-[a-z]+)?"\]/.test(line)
      ).join('\n'))
    }
  },{
    name:'workbench-utilities', enforce:'pre',
    async transform(css,id){
      if(!id.endsWith('/utilities.css')||id.includes('node_modules'))return
      const compiler=await compile(css,{loadStylesheet:async name=>{
        if(!['tailwindcss/theme.css','tailwindcss/utilities.css'].includes(name))throw Error('지원하지 않는 스타일')
        const path=resolve(name)
        return {base:'',path,content:await readFile(path,'utf8')}
      }})
      return compiler.build(['flex','items-center','gap-1','gap-2','flex-1','min-w-0','truncate','shrink-0','font-semibold','justify-between'])
    }
  }],
  build:{target:'es2022', manifest:true, assetsInlineLimit:0,
    rollupOptions:{onwarn(warning,forward){
      if(warning.code==='MODULE_LEVEL_DIRECTIVE'&&warning.message.includes('use client'))return
      forward(warning)
    }}}
})
