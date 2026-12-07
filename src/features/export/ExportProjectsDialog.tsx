import { useMutation } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useUserId } from '@/auth/AuthProvider'
import { FormError } from '@/components/Field'
import { FormDialog } from '@/components/FormDialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { useProjectCards } from '@/features/dashboard/queries'
import { errorMessage } from '@/lib/errors'
import { pluralize } from '@/lib/format'
import { notify } from '@/lib/notify'
import { canEdit } from '@/lib/types'
import { buildProjectsExport, downloadProjectsExport } from './exportProjects'

/**
 * Downloads every Project the user can access (My Projects and Shared with me, Active and
 * Inactive) as one JSON file. .env files and Credentials are opt-in, and only come along for
 * Projects where the user is an Owner or Editor.
 */
export function ExportProjectsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const userId = useUserId()
  const { data: cards } = useProjectCards()
  const [includeSecrets, setIncludeSecrets] = useState(false)
  const checkboxId = useId()

  const exportProjects = useMutation({
    mutationFn: () => buildProjectsExport({ userId, includeSecrets }),
    onSuccess: (data) => {
      downloadProjectsExport(data)
      notify.success(`Exported ${pluralize(data.projects.length, 'Project')}`)
      onClose()
    },
  })

  const total = cards?.length
  const viewerOnly = cards?.filter((c) => !canEdit(c.my_role)).length ?? 0

  return (
    <FormDialog
      open={open}
      onClose={onClose}
      size="sm"
      title="Export Projects"
      description={
        total === undefined
          ? 'Download every Project you can access as a JSON file.'
          : `Download ${total === 1 ? 'the 1 Project' : `all ${total} Projects`} you can access, Active and Inactive, as one JSON file.`
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => exportProjects.mutate()} loading={exportProjects.isPending} disabled={total === 0}>
            Export JSON
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormError message={exportProjects.error ? errorMessage(exportProjects.error) : null} />
        <p className="text-sm text-muted-foreground">
          Includes each Project's details, Members, Quick Links, Repository, Environments with their Releases, and the
          Board with its Columns, Tasks and Labels.
        </p>
        <div className="flex items-start gap-3">
          <Checkbox
            id={checkboxId}
            checked={includeSecrets}
            onCheckedChange={(checked) => setIncludeSecrets(checked === true)}
            className="mt-0.5"
          />
          <div className="flex flex-col gap-1">
            <Label htmlFor={checkboxId}>Include .env files and Credentials</Label>
            <p className="text-xs text-muted-foreground">
              The file will contain secrets in plain text. Keep it somewhere safe.
              {viewerOnly > 0 &&
                ` Left out for the ${pluralize(viewerOnly, 'Project')} where you are a Viewer.`}
            </p>
          </div>
        </div>
      </div>
    </FormDialog>
  )
}
