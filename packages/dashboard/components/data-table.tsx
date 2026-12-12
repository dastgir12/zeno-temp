'use client'

import { useState, type ReactNode } from 'react'
import {
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type PaginationState,
  type RowSelectionState,
  type SortingState,
  type VisibilityState,
} from '@tanstack/react-table'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
} from 'lucide-react'
import { Skeleton } from './skeleton'

declare module '@tanstack/react-table' {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface ColumnMeta<TData, TValue> {
    cellClassName?: string
    headerClassName?: string
  }
}

interface DataTableProps<TData> {
  data: TData[]
  columns: ColumnDef<TData, unknown>[]
  getRowId?: (row: TData, index: number) => string
  rowSelection?: RowSelectionState
  onRowSelectionChange?: (updater: RowSelectionState | ((old: RowSelectionState) => RowSelectionState)) => void
  initialSorting?: SortingState
  globalFilter?: string
  onGlobalFilterChange?: (value: string) => void
  enablePagination?: boolean
  defaultPageSize?: number
  pageSizeOptions?: number[]
  enableVirtualization?: boolean
  virtualMaxHeight?: number
  isLoading?: boolean
  footerAction?: ReactNode
}

function getPageItems(current: number, total: number): (number | 'ellipsis')[] {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i)
  }
  const items: (number | 'ellipsis')[] = [0]
  const left = Math.max(1, current - 1)
  const right = Math.min(total - 2, current + 1)
  if (left > 1) items.push('ellipsis')
  for (let i = left; i <= right; i++) items.push(i)
  if (right < total - 2) items.push('ellipsis')
  items.push(total - 1)
  return items
}

export function DataTable<TData>({
  data,
  columns,
  getRowId,
  rowSelection,
  onRowSelectionChange,
  initialSorting = [],
  globalFilter,
  onGlobalFilterChange,
  enablePagination = true,
  defaultPageSize = 5,
  pageSizeOptions = [5, 10, 20, 50],
  isLoading = false,
  footerAction,
}: DataTableProps<TData>) {
  const [sorting, setSorting] = useState<SortingState>(initialSorting)
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({})
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: defaultPageSize,
  })

  const table = useReactTable({
    data,
    columns,
    getRowId,
    state: {
      sorting,
      columnVisibility,
      ...(enablePagination ? { pagination } : {}),
      ...(rowSelection !== undefined ? { rowSelection } : {}),
      ...(globalFilter !== undefined ? { globalFilter } : {}),
    },
    onSortingChange: setSorting,
    onColumnVisibilityChange: setColumnVisibility,
    ...(enablePagination ? { onPaginationChange: setPagination } : {}),
    ...(onRowSelectionChange ? { onRowSelectionChange, enableRowSelection: true } : {}),
    ...(onGlobalFilterChange ? { onGlobalFilterChange } : {}),
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    ...(enablePagination ? { getPaginationRowModel: getPaginationRowModel() } : {}),
  })

  const totalRows = table.getFilteredRowModel().rows.length
  const visibleRows = table.getRowModel().rows

  const pageCount = Math.max(1, table.getPageCount())
  const currentPageIndex = table.getState().pagination.pageIndex
  const currentPageSize = table.getState().pagination.pageSize
  const startRow = totalRows === 0 ? 0 : currentPageIndex * currentPageSize + 1
  const endRow = Math.min(totalRows, (currentPageIndex + 1) * currentPageSize)

  if (isLoading) {
    return (
      <div className="dm-skel-table" role="status" aria-live="polite" aria-label="Loading rows">
        {Array.from({ length: 5 }, (_, index) => (
          <div key={index} className="dm-skel-table-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Skeleton width={32} height={32} radius="50%" />
              <div className="dm-skel-stack" style={{ flex: 1 }}>
                <Skeleton width="65%" height={13} />
                <Skeleton width="45%" height={11} />
              </div>
            </div>
            <Skeleton width="75%" height={13} />
            <Skeleton width={76} height={24} radius={6} />
            <Skeleton width={60} height={13} />
          </div>
        ))}
      </div>
    )
  }

  return (
    <div>
      <div className="dm-table-scroll">
        <table className="dm-table">
          <thead>
            {table.getHeaderGroups().map((headerGroup) => (
              <tr key={headerGroup.id}>
                {headerGroup.headers.map((header) => {
                  const canSort = header.column.getCanSort()
                  const sorted = header.column.getIsSorted()
                  const headerClass = header.column.columnDef.meta?.headerClassName

                  return (
                    <th
                      key={header.id}
                      className={headerClass}
                      aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined}
                    >
                      {header.isPlaceholder ? null : canSort ? (
                        <button
                          type="button"
                          className={`dm-sort-header ${sorted ? 'is-sorted' : ''}`}
                          onClick={header.column.getToggleSortingHandler()}
                        >
                          <span>{flexRender(header.column.columnDef.header, header.getContext())}</span>
                          {sorted === 'asc' ? (
                            <ArrowUp aria-hidden="true" />
                          ) : sorted === 'desc' ? (
                            <ArrowDown aria-hidden="true" />
                          ) : (
                            <ArrowUpDown aria-hidden="true" className="dm-sort-idle" />
                          )}
                        </button>
                      ) : (
                        flexRender(header.column.columnDef.header, header.getContext())
                      )}
                    </th>
                  )
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {visibleRows.map((row) => (
              <tr key={row.id} data-state={row.getIsSelected() ? 'selected' : undefined}>
                {row.getVisibleCells().map((cell) => (
                  <td key={cell.id} className={cell.column.columnDef.meta?.cellClassName}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {enablePagination && totalRows > 0 && (
        <div className="dm-table-footer dm-table-pagination-bar">
          <div className="dm-pagination-meta">
            <span>
              {startRow}–{endRow} of {totalRows}
            </span>
            {sorting.length > 0 && (
              <button
                type="button"
                className="dm-clear-sort"
                onClick={() => table.resetSorting()}
              >
                Clear sort
              </button>
            )}
            {footerAction}
          </div>

          <div className="dm-pagination" role="navigation" aria-label="Table pagination">
            <button
              type="button"
              aria-label="First page"
              disabled={!table.getCanPreviousPage()}
              onClick={() => table.setPageIndex(0)}
            >
              <ChevronsLeft aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Previous page"
              disabled={!table.getCanPreviousPage()}
              onClick={() => table.previousPage()}
            >
              <ChevronLeft aria-hidden="true" />
            </button>
            {getPageItems(currentPageIndex, pageCount).map((item, idx) =>
              item === 'ellipsis' ? (
                <span key={`ellipsis-${idx}`} className="dm-pagination-ellipsis" aria-hidden="true">
                  …
                </span>
              ) : (
                <button
                  key={item}
                  type="button"
                  aria-label={`Page ${item + 1}`}
                  aria-current={currentPageIndex === item ? 'page' : undefined}
                  className={currentPageIndex === item ? 'is-current' : ''}
                  onClick={() => table.setPageIndex(item)}
                >
                  {item + 1}
                </button>
              ),
            )}
            <button
              type="button"
              aria-label="Next page"
              disabled={!table.getCanNextPage()}
              onClick={() => table.nextPage()}
            >
              <ChevronRight aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Last page"
              disabled={!table.getCanNextPage()}
              onClick={() => table.setPageIndex(pageCount - 1)}
            >
              <ChevronsRight aria-hidden="true" />
            </button>
          </div>

          <div className="dm-pagination-controls">
            <label className="dm-page-size-select">
              <span>Per page</span>
              <select
                value={currentPageSize}
                onChange={(event) => table.setPageSize(Number(event.target.value))}
                aria-label="Rows per page"
              >
                {pageSizeOptions.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </label>
            <span className="dm-pagination-summary">
              Page {currentPageIndex + 1} of {pageCount}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}
