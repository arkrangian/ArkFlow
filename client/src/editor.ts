import type {DocumentDto,Definition} from './api'
export type Draft={body:Record<string,unknown>,tables:Definition[],removed_table_ids:string[]}
export type EditorProps={doc:DocumentDto,active:boolean,dirty:boolean,onSave:()=>Promise<DocumentDto|null>,onChange:()=>void,onError:(message:string)=>void}
export type EditorHandle={
  jump?(table:DocumentDto['tables'][number],source:string):void
  commit():Promise<void>
  snapshot():Promise<Draft>
  saved(doc:DocumentDto):void
  exportXlsx?():Promise<Blob>
  importXlsx?(file:File):Promise<void>
}
