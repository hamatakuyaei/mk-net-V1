// Adapt Durable Object SQLite to the small synchronous interface used by Node.js.
export function cloudStore(storage){
  const sql=storage.sql;
  return {
    exec:query=>sql.exec(query),
    prepare:query=>({
      all:(...args)=>sql.exec(query,...args).toArray(),
      get:(...args)=>sql.exec(query,...args).toArray()[0],
      run:(...args)=>sql.exec(query,...args).toArray()
    }),
    transaction:callback=>storage.transactionSync(callback)
  };
}
