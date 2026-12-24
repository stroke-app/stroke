-- A made-up coffee shop. The rows come from arithmetic, so every run gives the same ones.
drop view if exists sales_by_day;
drop table if exists order_items;
drop table if exists orders;
drop table if exists products;
drop table if exists customers;
create table customers (id integer primary key, name text not null, email text not null unique, country text, vip boolean not null default 0, joined_at text not null default current_timestamp);
create table products (id integer primary key, name text not null, price real not null, stock integer not null default 0);
create table orders (id integer primary key, customer_id integer not null references customers(id), status text not null default 'open', placed_on text not null, note text);
create table order_items (order_id integer not null references orders(id), product_id integer not null references products(id), quantity integer not null default 1, primary key (order_id, product_id));
create index orders_customer on orders(customer_id);
with recursive n(i) as (select 1 union all select i + 1 from n where i < 400)
insert into customers select i,
  json_extract('["Asha","Ben","Chloe","Diego","Emi","Farah","Goran","Hana","Ines","Jonas"]', '$[' || (i * 7 % 10) || ']') || ' ' ||
  json_extract('["Rai","Okoro","Martin","Ruiz","Tanaka","Aziz","Ilic","Kim","Costa"]', '$[' || (i * 5 % 9) || ']'),
  'customer' || i || '@example.com', json_extract('["NP","GB","FR","ES","JP","US",null]', '$[' || (i % 7) || ']'), i % 9 = 0,
  datetime('2026-01-01', '+' || (i * 17 % 330) || ' days', '+' || (i * 37 % 1440) || ' minutes') from n;
with recursive n(i) as (select 1 union all select i + 1 from n where i < 24)
insert into products select i,
  json_extract('["Pour-over kettle","Ceramic mug","Hand grinder","Paper filters","Scale","Milk jug","Tasting spoon","House blend"]', '$[' || (i % 8) || ']') || case when i > 8 then ' ' || (1 + i / 8) else '' end,
  round(4 + i * 13 % 90 + 0.5, 2), i * 31 % 120 from n;
with recursive n(i) as (select 1 union all select i + 1 from n where i < 3000)
insert into orders select i, 1 + i * 13 % 400, json_extract('["paid","paid","shipped","open","refunded"]', '$[' || (i * 3 % 5) || ']'),
  date('2026-01-01', '+' || (i / 9) || ' days'), case when i % 11 = 0 then 'Leave it with the neighbour' end from n;
insert into order_items select o.id, 1 + (o.id * k.v) % 24, 1 + (o.id + k.v) % 4 from orders o, (select 5 v union select 7 union select 11) k where (o.id + k.v) % 3 > 0 group by 1, 2;
create view sales_by_day as select o.placed_on as day, count(distinct o.id) as orders, round(sum(i.quantity * p.price), 2) as revenue
  from orders o join order_items i on i.order_id = o.id join products p on p.id = i.product_id where o.status <> 'refunded' group by 1;
