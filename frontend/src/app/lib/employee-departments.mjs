/** @param {Pick<import('../dashboard/types').Employee, 'department' | 'organizationAssignments'>} employee */
export function employeeDepartmentOptions(employee, { showCompanyLevel = true } = {}) {
  if (employee.organizationAssignments?.length) {
    /** @type {Map<string, { id: string, label: string }>} */
    const departments = new Map();
    for (const placement of employee.organizationAssignments) {
      departments.set(placement.departmentId, {
        id: placement.departmentId,
        label: !showCompanyLevel && placement.subcategoryName == null
          ? placement.departmentName
          : departmentPlacementLabel(placement),
      });
    }
    return [...departments.values()];
  }
  return employee.department ? [{ id: 'legacy:' + employee.department, label: employee.department }] : [];
}

/** @param {Pick<import('../companies/organization-api').Placement, 'departmentName' | 'subcategoryName'>} placement */
export function departmentPlacementLabel({ departmentName, subcategoryName }) {
  return `${subcategoryName ?? 'Company-level department'} · ${departmentName}`;
}

/** @param {Pick<import('../dashboard/types').Employee, 'department' | 'organizationAssignments'>} employee */
export function employeeDepartmentNames(employee) {
  return employeeDepartmentOptions(employee).map(({ label }) => label);
}
