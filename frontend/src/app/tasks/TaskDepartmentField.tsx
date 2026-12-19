import { organizationDepartments, type Organization } from '../companies/organization-api';
import type { Task } from '../dashboard/types';

export function taskDepartmentLabel(
  { name, shopId }: { name: string; shopId: string | null },
  organization?: Organization,
  filter = false,
) {
  const shop = organization?.subcategories.find(({ id }) => id === shopId);
  if (filter) return shop?.code ? `${shop.code} : ${name}` : name;
  return shop ? `${shop.code || shop.name} · ${name}` : name;
}

export function TaskDepartmentField({
  organization, departmentId, onDepartment, field, filter = false, disabled, existing, shopId, required, compact, label = 'Department',
}: {
  organization?: Organization;
  departmentId: string;
  onDepartment: (id: string) => void;
  field: string;
  filter?: boolean;
  disabled?: boolean;
  existing?: Task | null;
  shopId?: string;
  required?: boolean;
  compact?: boolean;
  label?: string;
}) {
  const departments = organizationDepartments(organization).filter((department) =>
    (filter || department.active) && (!shopId || !department.shopId || department.shopId === shopId),
  );
  const missing = departmentId && !departments.some(({ id }) => id === departmentId);
  if (!departments.length && !missing) return null;

  const selector = (
    <select aria-label={filter || compact ? label : undefined} className={field} value={departmentId} onChange={(event) => onDepartment(event.target.value)} disabled={disabled} required={required}>
      <option value="" disabled={required || (!filter && Boolean(existing?.departmentId))}>
        {filter ? 'All departments' : required ? 'Select a department' : 'No specific department'}
      </option>
      {missing ? <option value={departmentId} disabled>{existing?.departmentName ?? 'Current department'} (Unavailable)</option> : null}
      {departments.map((department) => (
        <option key={department.id} value={department.id}>
          {filter || compact ? taskDepartmentLabel(department, organization, filter) : (
            (organization?.allowsSubcategories ? (department.shopName || 'Company-level') + ' · ' : '') + department.name
          )}{department.active ? '' : ' (Inactive)'}
        </option>
      ))}
    </select>
  );

  return filter || compact ? selector : (
    <label className="block min-w-0 text-sm font-medium">
      {label}
      {selector}
    </label>
  );
}
